//! Client synchronisation commands: session lifecycle, status, the durable
//! offline queue (N30) and the real WebSocket transport (N83).
//!
//! The heavy lifting of the state machine, ordered replay and restart
//! persistence lives in [`znotes_core::sync_state`]. This module is the desktop
//! shell around it and the place the two are finally joined:
//!
//! * [`sync_connect`] — validate the server URL/token, open the vault's outbox,
//!   start the supervisor and (re)connect;
//! * [`sync_status`] — snapshot for the status widget;
//! * [`sync_now`] — user-initiated retry ("click the status icon");
//! * [`sync_disconnect`] — stop the session without dropping queued edits;
//! * [`sync_apply_local_note`] — the write-path seam: turn a saved note body
//!   into a CRDT update and enqueue it (offline edits really enter the outbox).
//!
//! # Transport (N83)
//!
//! [`SocketTransport`] speaks the `znotes-sync` postcard protocol over a
//! `tokio-tungstenite` WebSocket. One server connection is scoped to a single
//! document (that is how the server's `/sync` endpoint authenticates), so the
//! transport lazily keeps **one socket per document** and caches them across
//! flushes. Each socket performs the `Hello → (Update…) → Ack` handshake before
//! a flush may use it, which is what makes a genuine session (auth + document
//! accepted) the gate for `Connected`.
//!
//! # Watching the open note (N86)
//!
//! A `/sync` socket is also the only way to *receive* another device's edits:
//! the server fans an applied update out to every live socket of that document.
//! Queue-driven sockets alone are not enough — a reader that never saves
//! anything has an empty outbox, so it would never open a socket and would stay
//! mute while a peer types.
//!
//! The shell therefore declares the note it shows: [`sync_watch_doc`] /
//! [`sync_unwatch_doc`] keep an *active subscription set* beside the outbox, and
//! the supervisor opens a live session for the union of both
//! ([`merge_session_docs`]). A watched session says `Hello` with the local
//! [`DocRegistry`] state vector, so the server answers only the frames this
//! replica is missing instead of the whole document. Closing the note removes
//! the subscription; the socket is released on the next tick, so a closed note
//! stops receiving while an open one keeps folding remote edits in place
//! (`sync:doc-update` → the shell's existing re-read hook).
//!
//! # Remote updates (N83)
//!
//! Frames arriving on a live socket are drained through
//! [`LiveTransport::poll_remote`], applied to the local [`DocRegistry`] (the
//! sync-side document store), persisted to `<vault>/.znotes/sync/docs/<id>.bin`
//! and, when the merged text actually changed, written back to the note's
//! SQLite body and announced through the `sync:doc-update` event so the editor
//! can refresh.
//!
//! # Backoff (N83)
//!
//! The earlier supervisor probed the host with a plain TCP connect and always
//! emitted `Connected`, which resets the failure counter — so a transport that
//! kept failing right after the probe could never grow its backoff. Now a
//! connection attempt only yields `Connected` when the real WebSocket handshake
//! succeeds; every failure maps to `ConnectionLost` through
//! [`znotes_core::transport::connection_attempt_event`], so the delay grows
//! 1 → 2 → 4 → 8 … seconds.
//!
//! # Secrets
//!
//! The token is held in memory only. It is never written to the outbox, never
//! included in status snapshots and never logged (connect errors name the host,
//! never the query string that carries the token).

use std::collections::{HashMap, VecDeque};
use std::net::{TcpStream, ToSocketAddrs};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio::time::Instant;

use futures_util::{SinkExt, StreamExt};
use serde::Serialize;
use specta::Type;
use tauri::{AppHandle, Emitter, State};
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::{connect_async_tls_with_config, MaybeTlsStream, WebSocketStream};
use yrs::{GetString, Text, Transact};
use znotes_core::sync_state::{
    SyncEvent, SyncOutbox, SyncPhase, SyncState, SyncStoreError, SyncTransport,
};
use znotes_core::transport::{connection_attempt_event, parse_server_url, ServerEndpoint};
use znotes_sync::{decode, encode, DocRegistry, SyncMessage, DEFAULT_TEXT_FIELD};

use super::{AppError, ErrorCode};
use crate::state::AppState;

/// Event name the status widget listens to.
pub const SYNC_STATUS_EVENT: &str = "sync:status";
/// Event name emitted when a remote update changed a local note body.
pub const SYNC_DOC_EVENT: &str = "sync:doc-update";

/// Outbox file name under `<vault>/.znotes/sync/`.
const OUTBOX_FILE: &str = "outbox.toml";
/// Directory (under `<vault>/.znotes/sync/`) that mirrors per-document CRDT
/// state so a restart can rebuild the registry without a full re-download.
const DOCS_DIR: &str = "docs";

/// How long a reachability probe may take before it counts as a failure.
const PROBE_TIMEOUT: Duration = Duration::from_secs(3);
/// How long a WebSocket upgrade may take.
const CONNECT_TIMEOUT: Duration = Duration::from_secs(8);
/// How long the `Hello → Ack` handshake may take.
const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(8);
/// How long a single send may block before it counts as a dropped connection.
const IO_TIMEOUT: Duration = Duration::from_secs(8);
/// Upper bound on frames drained from one socket per supervisor tick.
const MAX_DRAIN_PER_CONN: usize = 64;

/// Period of the supervisor tick. Short enough to react to `sync_now`, long
/// enough to be invisible in CPU usage.
const TICK: Duration = Duration::from_millis(400);

/// How often a healthy connection is re-probed / pinged.
const HEALTH_INTERVAL_SECS: i64 = 10;

/* -------------------------------------------------------------------------- */
/* IPC DTOs                                                                    */
/* -------------------------------------------------------------------------- */

/// The five phases, mirrored for the TypeScript bindings.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Type)]
#[serde(rename_all = "snake_case")]
pub enum SyncPhaseDto {
    /// Connected with nothing left to deliver.
    Idle,
    /// A session is being established.
    Connecting,
    /// Delivering (or retrying) queued work.
    Syncing,
    /// No session; edits keep queuing locally.
    Offline,
    /// Last attempt failed; the UI shows the reason and a retry affordance.
    Error,
}

impl From<SyncPhase> for SyncPhaseDto {
    fn from(phase: SyncPhase) -> Self {
        match phase {
            SyncPhase::Idle => SyncPhaseDto::Idle,
            SyncPhase::Connecting => SyncPhaseDto::Connecting,
            SyncPhase::Syncing => SyncPhaseDto::Syncing,
            SyncPhase::Offline => SyncPhaseDto::Offline,
            SyncPhase::Error => SyncPhaseDto::Error,
        }
    }
}

/// Snapshot rendered by the status widget.
#[derive(Debug, Clone, PartialEq, Serialize, Type)]
pub struct SyncStatusDto {
    /// Current phase.
    pub phase: SyncPhaseDto,
    /// Outbox entries waiting for delivery.
    pub pending_ops: u32,
    /// Payload segments across those entries.
    pub pending_segments: u32,
    /// Unix seconds of the last successful delivery, if any.
    ///
    /// Exposed as `f64` because the TypeScript bindings forbid `i64` (BigInt):
    /// whole seconds are exact in a JS number well past any realistic date.
    pub last_synced_at: Option<f64>,
    /// Last failure reason, for the error state.
    pub last_error: Option<String>,
    /// Server the session was configured for (never includes the token).
    pub server_url: Option<String>,
    /// Consecutive failures, for diagnostics/backoff display.
    pub consecutive_failures: u32,
    /// Unix seconds of the next automatic retry, if scheduled.
    pub retry_at: Option<f64>,
}

impl SyncStatusDto {
    fn from_state(state: &SyncState, server_url: Option<String>) -> Self {
        Self {
            phase: state.phase().into(),
            pending_ops: state.pending_ops(),
            pending_segments: state.pending_segments(),
            last_synced_at: state.last_synced_at().map(|value| value as f64),
            last_error: state.last_error().map(str::to_string),
            server_url,
            consecutive_failures: state.consecutive_failures(),
            retry_at: state.retry_at().map(|value| value as f64),
        }
    }

    fn offline() -> Self {
        Self::from_state(&SyncState::new(), None)
    }
}

/// Payload of the `sync:doc-update` event.
#[derive(Debug, Clone, Serialize)]
pub struct SyncDocUpdateDto {
    /// The CRDT document that changed (`note-<id>`).
    pub doc_id: String,
    /// The numeric note id, when the doc id names a note.
    pub note_id: Option<i64>,
}

/* -------------------------------------------------------------------------- */
/* Runtime                                                                     */
/* -------------------------------------------------------------------------- */

struct WorkerHandle {
    stop: Arc<AtomicBool>,
}

#[derive(Default)]
struct SyncRuntime {
    server_url: Option<String>,
    /// In-memory only; never persisted or emitted.
    token: Option<String>,
    outbox: Option<SyncOutbox>,
    outbox_path: Option<PathBuf>,
    /// Local CRDT document store shared by the write path and the supervisor.
    docs: Option<DocRegistry>,
    docs_dir: Option<PathBuf>,
    /// The vault index database, for writing a merged remote body back.
    db_path: Option<PathBuf>,
    worker: Option<WorkerHandle>,
    /// Bumped on every new supervisor; stale workers stop writing.
    generation: u64,
    /// Documents the open editor is showing (N86). The supervisor opens a live
    /// session for these even with an empty outbox, so another device's edits
    /// arrive as they are typed; an entry is removed when the note closes.
    watched: Vec<String>,
}

impl SyncRuntime {
    /// Add `doc_id` to the subscription set. Returns whether it was new.
    fn watch(&mut self, doc_id: &str) -> bool {
        if self.watched.iter().any(|id| id == doc_id) {
            return false;
        }
        self.watched.push(doc_id.to_string());
        true
    }

    /// Remove `doc_id` from the subscription set. Returns whether it was there.
    fn unwatch(&mut self, doc_id: &str) -> bool {
        let before = self.watched.len();
        self.watched.retain(|id| id != doc_id);
        self.watched.len() != before
    }
}

fn runtime() -> &'static Mutex<SyncRuntime> {
    static RUNTIME: OnceLock<Mutex<SyncRuntime>> = OnceLock::new();
    RUNTIME.get_or_init(|| Mutex::new(SyncRuntime::default()))
}

/// Lock the runtime, recovering the guard if a previous holder panicked.
///
/// The value is plain in-memory state; a poisoned mutex carries no invariant
/// worth aborting the application over.
fn lock_runtime() -> MutexGuard<'static, SyncRuntime> {
    runtime()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn next_generation() -> u64 {
    static NEXT: AtomicU64 = AtomicU64::new(1);
    NEXT.fetch_add(1, Ordering::Relaxed)
}

fn now_unix() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|elapsed| i64::try_from(elapsed.as_secs()).unwrap_or(i64::MAX))
        .unwrap_or(0)
}

fn status_of(rt: &SyncRuntime) -> SyncStatusDto {
    match rt.outbox.as_ref() {
        Some(outbox) => SyncStatusDto::from_state(outbox.state(), rt.server_url.clone()),
        None => SyncStatusDto::offline(),
    }
}

fn emit_status(app: &AppHandle, status: &SyncStatusDto) {
    // A missing listener is not an error; the next snapshot is still readable
    // through `sync_status`.
    let _ = app.emit(SYNC_STATUS_EVENT, status.clone());
}

fn emit_current(app: &AppHandle) {
    let status = {
        let rt = lock_runtime();
        status_of(&rt)
    };
    emit_status(app, &status);
}

/// The outbox path for the currently open vault.
fn sync_paths(state: &AppState) -> Result<(PathBuf, PathBuf, PathBuf), AppError> {
    let vault = state.vault().ok_or_else(|| {
        AppError::new(
            ErrorCode::InvalidQuery,
            "no vault is open, so sync cannot be configured",
        )
    })?;
    let sync_dir = vault.vault_path.join(".znotes").join("sync");
    Ok((
        sync_dir.join(OUTBOX_FILE),
        sync_dir.join(DOCS_DIR),
        vault.db_path,
    ))
}

fn map_store_error(error: SyncStoreError) -> AppError {
    match &error {
        SyncStoreError::Io { .. } => AppError::with_detail(
            ErrorCode::Io,
            "无法读写本地同步队列",
            error.to_string(),
        ),
        SyncStoreError::Corrupt(_) => AppError::with_detail(
            ErrorCode::Internal,
            "本地同步队列文件损坏，请检查 .znotes/sync/outbox.toml",
            error.to_string(),
        ),
        SyncStoreError::Version { .. } => AppError::with_detail(
            ErrorCode::Conflict,
            "同步队列由更新版本的客户端写入，请升级后再打开此 vault",
            error.to_string(),
        ),
        SyncStoreError::State(_) => AppError::with_detail(
            ErrorCode::Conflict,
            "同步状态迁移被拒绝",
            error.to_string(),
        ),
    }
}

/* -------------------------------------------------------------------------- */
/* Local document store                                                       */
/* -------------------------------------------------------------------------- */

/// File name a document's persisted CRDT state is written to, if the id is
/// filesystem-safe. Note ids (`note-<n>`) always are.
fn doc_file_name(doc_id: &str) -> Option<String> {
    let safe = !doc_id.is_empty()
        && doc_id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'));
    safe.then(|| format!("{doc_id}.bin"))
}

/// Rebuild the local registry from the persisted per-document files.
fn load_docs(dir: &Path) -> DocRegistry {
    let mut registry = DocRegistry::new();
    let Ok(entries) = std::fs::read_dir(dir) else {
        return registry;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.extension().and_then(|ext| ext.to_str()) != Some("bin") {
            continue;
        }
        let Some(doc_id) = path.file_stem().and_then(|stem| stem.to_str()) else {
            continue;
        };
        if let Ok(bytes) = std::fs::read(&path) {
            registry.create(doc_id);
            let _ = registry.apply_update(doc_id, &bytes);
        }
    }
    registry
}

/// Persist a document's full state so a restart can restore it without a full
/// re-download. Best effort: a failed write only costs a re-fetch.
fn persist_doc(dir: &Path, docs: &DocRegistry, doc_id: &str) {
    let Some(name) = doc_file_name(doc_id) else {
        return;
    };
    let Ok(update) = docs.full_update(doc_id) else {
        return;
    };
    let _ = std::fs::create_dir_all(dir);
    let _ = znotes_core::write_atomic(&dir.join(name), &update);
}

/// Parse `note-<id>` into the numeric note id.
fn note_id_from_doc(doc_id: &str) -> Option<i64> {
    doc_id
        .strip_prefix("note-")
        .and_then(|rest| rest.parse::<i64>().ok())
}

/// The document id a note is synced under.
fn doc_for_note(note_id: i64) -> String {
    format!("note-{note_id}")
}

/// Write a merged remote body back to the note's SQLite copy and return whether
/// it was written. Failures are swallowed: the CRDT store is still consistent
/// and the next save will reconcile.
fn persist_note_body(db_path: &Path, doc_id: &str, text: &str) {
    let Some(note_id) = note_id_from_doc(doc_id) else {
        return;
    };
    let Ok(conn) = znotes_core::db::open_db(db_path.to_string_lossy().as_ref()) else {
        return;
    };
    let _ = znotes_core::recovery::save_note_body(&conn, note_id, text, None);
}

/// Replace a document's text with `markdown`, returning the resulting `yrs`
/// update (empty when the text already matched).
fn set_doc_text(docs: &mut DocRegistry, doc_id: &str, markdown: &str) -> Option<Vec<u8>> {
    if !docs.contains(doc_id) {
        docs.create(doc_id);
    }
    let doc = docs.get(doc_id)?;
    // Resolve the root text *before* opening the write transaction: the
    // `yrs` store cannot be borrowed both ways at once.
    let text = doc.get_or_insert_text(DEFAULT_TEXT_FIELD);
    let mut txn = doc.transact_mut();
    let current = text.get_string(&txn);
    if current == markdown {
        return None;
    }
    let current_len = text.len(&txn);
    if current_len > 0 {
        text.remove_range(&mut txn, 0, current_len);
    }
    if !markdown.is_empty() {
        text.insert(&mut txn, 0, markdown);
    }
    let update = txn.encode_update_v1();
    Some(update)
}

/* -------------------------------------------------------------------------- */
/* Transport seam                                                              */
/* -------------------------------------------------------------------------- */

/// Factory for the wire transport used to flush the outbox.
///
/// Kept as an injection point so a test or an alternate transport can replace
/// the socket without touching the supervisor. The default factory builds the
/// real [`SocketTransport`].
pub type TransportFactory = dyn Fn() -> Box<dyn SyncTransport + Send> + Send + Sync;

fn transport_slot() -> &'static Mutex<Option<Arc<TransportFactory>>> {
    static SLOT: OnceLock<Mutex<Option<Arc<TransportFactory>>>> = OnceLock::new();
    SLOT.get_or_init(|| Mutex::new(None))
}

/// Install an alternate wire transport. With none installed the supervisor
/// builds the real [`SocketTransport`].
pub fn install_transport_factory(factory: Arc<TransportFactory>) {
    let mut slot = transport_slot()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    *slot = Some(factory);
}

/// A document update received from the server and not yet applied locally.
#[derive(Debug)]
struct RemoteUpdate {
    doc_id: String,
    update: Vec<u8>,
}

/// One document the supervisor wants a live session for, with the local state
/// vector to announce in `Hello`.
///
/// An empty vector means "I have nothing yet": the server answers the full
/// document, which is how a fresh replica (an observer that has never saved)
/// bootstraps. A replica that already holds content sends its real vector, so
/// only missing frames come back and re-applying known text can never double it.
#[derive(Debug, Clone, PartialEq, Eq)]
struct SessionDoc {
    doc_id: String,
    state_vector: Vec<u8>,
}

/// The richer transport interface the supervisor drives.
///
/// [`SyncTransport`] only knows how to *send* one payload, which is all the
/// outbox flush needs. The supervisor additionally needs to drain inbound
/// frames, keep sockets warm, and pre-establish the per-document sessions.
trait LiveTransport: SyncTransport {
    /// Drain inbound frames, returning document updates to apply. An I/O error
    /// means the session is gone and the caller must reconnect.
    fn poll_remote(&mut self) -> Result<Vec<RemoteUpdate>, String>;
    /// Send a keepalive to every open socket.
    fn keepalive(&mut self) -> Result<(), String>;
    /// Ensure a ready session exists for each of `docs` (idempotent).
    fn prepare(&mut self, docs: &[SessionDoc]) -> Result<(), String>;
    /// Drop every session whose document is not in `keep`, so a closed note
    /// stops receiving. Sockets for `keep` documents are left untouched.
    fn release(&mut self, keep: &[String]);
}

/// Boxed, thread-safe live transport owned by the supervisor thread.
type LiveSession = Box<dyn LiveTransport + Send>;

/// Adapter that lets an injected [`TransportFactory`] ride the supervisor.
struct FactoryTransport(Box<dyn SyncTransport + Send>);

impl SyncTransport for FactoryTransport {
    fn send(&mut self, doc_id: &str, payload: &[u8]) -> Result<(), String> {
        self.0.send(doc_id, payload)
    }
}

impl LiveTransport for FactoryTransport {
    fn poll_remote(&mut self) -> Result<Vec<RemoteUpdate>, String> {
        Ok(Vec::new())
    }
    fn keepalive(&mut self) -> Result<(), String> {
        Ok(())
    }
    fn prepare(&mut self, _docs: &[SessionDoc]) -> Result<(), String> {
        Ok(())
    }
    fn release(&mut self, _keep: &[String]) {}
}

/// Build the transport for a session: an installed factory wins, otherwise the
/// real socket transport.
fn make_live_transport(
    endpoint: &ServerEndpoint,
    token: &str,
) -> Result<LiveSession, String> {
    let slot = transport_slot()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    if let Some(factory) = slot.as_ref() {
        return Ok(Box::new(FactoryTransport(factory())));
    }
    Ok(Box::new(SocketTransport::new(endpoint, token)?))
}

/// A stable, non-zero `yrs` replica id derived from the document id.
fn client_id_for(doc_id: &str) -> u64 {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for byte in doc_id.as_bytes() {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    // `yrs` treats 0 as "pick one"; keep it non-zero and stable per document.
    hash | 1
}

/// One live WebSocket session to a single document.
struct DocLink {
    stream: WebSocketStream<MaybeTlsStream<tokio::net::TcpStream>>,
}

/// The real WebSocket transport: one cached socket per document, speaking the
/// `znotes-sync` postcard protocol.
struct SocketTransport {
    runtime: tokio::runtime::Runtime,
    /// `ws://host:port` (no path); per-document URLs append `/sync?…`.
    origin: String,
    token: String,
    /// Kept for the reachability fallback when no socket is open.
    endpoint: ServerEndpoint,
    conns: HashMap<String, DocLink>,
    /// Updates received during a handshake, waiting to be drained.
    pending: VecDeque<RemoteUpdate>,
}

impl SocketTransport {
    fn new(endpoint: &ServerEndpoint, token: &str) -> Result<Self, String> {
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .map_err(|error| format!("无法启动同步网络运行时：{error}"))?;
        Ok(Self {
            runtime,
            origin: format!("{}://{}", endpoint.scheme.as_str(), endpoint.authority()),
            token: token.to_string(),
            endpoint: endpoint.clone(),
            conns: HashMap::new(),
            pending: VecDeque::new(),
        })
    }

    fn doc_url(&self, doc_id: &str) -> String {
        format!(
            "{}{}?doc={}&token={}",
            self.origin,
            znotes_core::transport::SYNC_PATH,
            doc_id,
            self.token
        )
    }

    /// Open (and handshake) a session for `doc_id` if one is not already live.
    ///
    /// The handshake is `Hello(doc, client_id, state_vector)` followed by the
    /// server's `Update(diff)` and `Ack`, where `state_vector` is what this
    /// replica already holds (empty for a fresh one). Waiting for the `Ack` is
    /// what makes a rejected token / wrong document surface here as an error
    /// instead of after the first flush.
    fn open_doc(&mut self, doc_id: &str, state_vector: &[u8]) -> Result<(), String> {
        if self.conns.contains_key(doc_id) {
            return Ok(());
        }
        let url = self.doc_url(doc_id);
        let connector = super::devices::websocket_connector()?;
        let runtime = &self.runtime;
        let upgraded = runtime.block_on(async {
            tokio::time::timeout(
                CONNECT_TIMEOUT,
                connect_async_tls_with_config(url.as_str(), None, false, Some(connector)),
            )
            .await
        });
        let mut stream = match upgraded {
            Ok(Ok((stream, _response))) => stream,
            // The error is deliberately not formatted: the URL carries the
            // token and `tungstenite` may echo it.
            Ok(Err(_)) => return Err(format!("无法连接同步服务器（{}）", self.origin)),
            Err(_) => return Err("连接同步服务器超时".to_string()),
        };

        let hello = SyncMessage::hello(doc_id, client_id_for(doc_id), state_vector.to_vec());
        let hello_bytes = encode(&hello).map_err(|error| error.to_string())?;
        let runtime = &self.runtime;
        runtime
            .block_on(stream.send(Message::binary(hello_bytes)))
            .map_err(|_| "发送同步握手失败".to_string())?;
        let mut initial: Vec<Vec<u8>> = Vec::new();
        loop {
            // Create the timeout *inside* `block_on`: a `tokio` timer needs a
            // runtime context, which only exists while the future is polled.
            let frame = runtime.block_on(async {
                tokio::time::timeout(HANDSHAKE_TIMEOUT, stream.next()).await
            });
            match frame {
                Ok(Some(Ok(Message::Binary(data)))) => match decode(&data) {
                    Ok(SyncMessage::Update(message)) => initial.push(message.update),
                    Ok(SyncMessage::Ack(_)) => break,
                    Ok(SyncMessage::Ping { nonce }) => {
                        if let Ok(pong) = encode(&SyncMessage::Pong { nonce }) {
                            let _ = runtime.block_on(async {
                                stream.send(Message::binary(pong)).await
                            });
                        }
                    }
                    Ok(_) => {}
                    Err(_) => return Err("同步服务器返回了无法解析的帧".to_string()),
                },
                Ok(Some(Ok(Message::Ping(payload)))) => {
                    let _ = runtime.block_on(async {
                        stream.send(Message::Pong(payload)).await
                    });
                }
                Ok(Some(Ok(Message::Pong(_)))) => {}
                Ok(Some(Ok(Message::Frame(_)))) => {}
                Ok(Some(Ok(Message::Close(_))) | None) => {
                    return Err("同步服务器在握手阶段关闭了连接".to_string())
                }
                Ok(Some(Ok(Message::Text(_)))) => {
                    return Err("同步服务器发送了非二进制帧".to_string())
                }
                Ok(Some(Err(_))) => return Err("同步握手期间连接出错".to_string()),
                Err(_) => return Err("同步握手超时".to_string()),
            }
        }

        for update in initial {
            self.pending.push_back(RemoteUpdate {
                doc_id: doc_id.to_string(),
                update,
            });
        }
        self.conns.insert(doc_id.to_string(), DocLink { stream });
        Ok(())
    }
}

impl SyncTransport for SocketTransport {
    fn send(&mut self, doc_id: &str, payload: &[u8]) -> Result<(), String> {
        // The supervisor primes every session (with its state vector) before a
        // flush, so this on-demand path only serves an op enqueued between the
        // tick's snapshot and the flush, or a save while no session exists.
        self.open_doc(doc_id, &[])?;
        let message = SyncMessage::update(doc_id, payload.to_vec());
        let bytes = encode(&message).map_err(|error| error.to_string())?;
        let runtime = &self.runtime;
        let link = self
            .conns
            .get_mut(doc_id)
            .ok_or_else(|| "同步连接已丢失".to_string())?;
        let sent = runtime.block_on(async {
            tokio::time::timeout(IO_TIMEOUT, link.stream.send(Message::binary(bytes))).await
        });
        match sent {
            Ok(Ok(())) => Ok(()),
            _ => {
                self.conns.remove(doc_id);
                Err("向同步服务器发送更新失败".to_string())
            }
        }
    }
}

impl LiveTransport for SocketTransport {
    fn poll_remote(&mut self) -> Result<Vec<RemoteUpdate>, String> {
        let mut updates: Vec<RemoteUpdate> = self.pending.drain(..).collect();
        if self.conns.is_empty() {
            return Ok(updates);
        }
        let runtime = &self.runtime;
        let conns = &mut self.conns;
        let mut broken: Option<String> = None;
        runtime.block_on(async {
            for (doc_id, link) in conns.iter_mut() {
                for _ in 0..MAX_DRAIN_PER_CONN {
                    // A zero-length timeout polls the stream exactly once: if a
                    // frame is ready it is returned, otherwise this yields.
                    match tokio::time::timeout(Duration::from_millis(0), link.stream.next()).await {
                        Err(_) => break,
                        Ok(Some(Ok(Message::Binary(data)))) => match decode(&data) {
                            Ok(SyncMessage::Update(message)) => updates.push(RemoteUpdate {
                                doc_id: message.doc_id,
                                update: message.update,
                            }),
                            Ok(SyncMessage::Ping { nonce }) => {
                                if let Ok(pong) = encode(&SyncMessage::Pong { nonce }) {
                                    let _ = link.stream.send(Message::binary(pong)).await;
                                }
                            }
                            Ok(_) | Err(_) => {}
                        },
                        Ok(Some(Ok(Message::Ping(payload)))) => {
                            let _ = link.stream.send(Message::Pong(payload)).await;
                        }
                        Ok(Some(Ok(Message::Pong(_)))) => {}
                        Ok(Some(Ok(Message::Frame(_)))) => {}
                        Ok(Some(Ok(Message::Close(_))) | None) => {
                            broken = Some(doc_id.clone());
                            break;
                        }
                        Ok(Some(Ok(Message::Text(_)))) => {
                            broken = Some(doc_id.clone());
                            break;
                        }
                        Ok(Some(Err(_))) => {
                            broken = Some(doc_id.clone());
                            break;
                        }
                    }
                }
            }
        });
        if let Some(doc_id) = broken {
            self.conns.remove(&doc_id);
            return Err(format!("与文档 {doc_id} 的同步连接已断开"));
        }
        Ok(updates)
    }

    fn keepalive(&mut self) -> Result<(), String> {
        if self.conns.is_empty() {
            // No open socket (empty queue): fall back to a cheap reachability
            // probe so a server that went away is still noticed.
            return probe_server(&self.endpoint);
        }
        let nonce = u64::try_from(now_unix()).unwrap_or(0);
        let runtime = &self.runtime;
        let conns = &mut self.conns;
        let mut broken: Option<String> = None;
        runtime.block_on(async {
            for (doc_id, link) in conns.iter_mut() {
                let Ok(ping) = encode(&SyncMessage::Ping { nonce }) else {
                    continue;
                };
                let sent =
                    tokio::time::timeout(IO_TIMEOUT, link.stream.send(Message::binary(ping))).await;
                let healthy = matches!(sent, Ok(Ok(())));
                if !healthy {
                    broken = Some(doc_id.clone());
                    break;
                }
            }
        });
        if let Some(doc_id) = broken {
            self.conns.remove(&doc_id);
            return Err(format!("与文档 {doc_id} 的同步连接已断开"));
        }
        Ok(())
    }

    fn prepare(&mut self, docs: &[SessionDoc]) -> Result<(), String> {
        for doc in docs {
            self.open_doc(&doc.doc_id, &doc.state_vector)?;
        }
        Ok(())
    }

    fn release(&mut self, keep: &[String]) {
        if self.conns.is_empty() {
            return;
        }
        let stale: Vec<String> = self
            .conns
            .keys()
            .filter(|doc_id| !keep.iter().any(|kept| kept == *doc_id))
            .cloned()
            .collect();
        if stale.is_empty() {
            return;
        }
        let drained: Vec<DocLink> = stale
            .iter()
            .filter_map(|doc_id| self.conns.remove(doc_id))
            .collect();
        if drained.is_empty() {
            return;
        }
        // Closing the socket is what actually leaves the server's broadcast
        // room: the session is scoped to one document, so there is nothing to
        // unsubscribe from short of ending it.
        let runtime = &self.runtime;
        runtime.block_on(async move {
            for mut link in drained {
                let _ = link.stream.close(None).await;
            }
        });
    }
}

impl Drop for SocketTransport {
    fn drop(&mut self) {
        if self.conns.is_empty() {
            return;
        }
        let runtime = &self.runtime;
        let conns = &mut self.conns;
        let drained: Vec<DocLink> = conns.drain().map(|(_, link)| link).collect();
        runtime.block_on(async move {
            for mut link in drained {
                let _ = link.stream.close(None).await;
            }
        });
    }
}

/* -------------------------------------------------------------------------- */
/* Commands                                                                    */
/* -------------------------------------------------------------------------- */

/// Open (or reuse) the outbox and local document store for the current vault,
/// making sure the paths match `state`.
fn ensure_runtime(rt: &mut SyncRuntime, state: &AppState) -> Result<(), AppError> {
    let (outbox_path, docs_dir, db_path) = sync_paths(state)?;
    if rt.outbox_path.as_deref() != Some(outbox_path.as_path()) {
        stop_worker(rt);
        rt.outbox = Some(SyncOutbox::open(&outbox_path).map_err(map_store_error)?);
        rt.docs = Some(load_docs(&docs_dir));
        rt.outbox_path = Some(outbox_path);
        rt.docs_dir = Some(docs_dir);
        // Subscriptions name documents of the previous vault: a different
        // vault's supervisor must not inherit (or leak) them.
        rt.watched.clear();
    }
    rt.db_path = Some(db_path);
    if rt.docs.is_none() {
        rt.docs = Some(DocRegistry::new());
    }
    Ok(())
}

/// Drop the old per-document sync cache (offline outbox + CRDT document
/// mirrors) after a whole-vault snapshot was applied locally.
///
/// The legacy `/sync` pipeline queues note bodies in `outbox.toml`; a queue
/// written before the vault was replaced would replay the replaced content back
/// to the server on the next connect. Clearing it (plus the in-memory runtime
/// when it belongs to the same vault) keeps that from happening while leaving
/// the account/session configuration untouched.
pub(crate) fn reset_sync_cache(sync_dir: &Path) {
    let outbox_path = sync_dir.join(OUTBOX_FILE);
    let docs_dir = sync_dir.join(DOCS_DIR);
    {
        let mut rt = lock_runtime();
        if rt.outbox_path.as_deref() == Some(outbox_path.as_path()) {
            stop_worker(&mut rt);
            rt.outbox = None;
            rt.docs = None;
            rt.outbox_path = None;
            rt.docs_dir = None;
            rt.watched.clear();
        }
    }
    let _ = std::fs::remove_file(&outbox_path);
    let _ = std::fs::remove_dir_all(&docs_dir);
}

/// Whether whole-vault sync owns this vault + account (first sync completed).
///
/// When true the legacy per-document `/sync` pipeline is bypassed entirely:
/// whole-vault snapshot pushes over `/api/web/vault` are the only server
/// channel, so queued `note-<id>` updates and `/sync` sockets would only
/// conflict with (or pollute) the snapshot.
fn vault_whole_sync_active(state: &AppState) -> bool {
    super::vault_sync::vault_sync_initialized(state)
}

/// Stop the legacy single-document `/sync` pipeline for good on this vault
/// once whole-vault sync is the active channel: stop its worker, clear the
/// session credentials and drop queued ops + `note-*.bin` mirrors (keeping
/// `vault-sync.json` and the account profile). Idempotent.
pub fn stop_old_single_doc_sync(app: &AppHandle, vault_path: &Path) {
    let status = stop_old_single_doc_sync_inner(vault_path);
    emit_status(app, &status);
}

/// The AppHandle-free core of [`stop_old_single_doc_sync`], so tests can pin
/// what is cleared and what is kept without a webview.
fn stop_old_single_doc_sync_inner(vault_path: &Path) -> SyncStatusDto {
    let now = now_unix();
    let status = {
        let mut rt = lock_runtime();
        stop_worker(&mut rt);
        rt.token = None;
        rt.server_url = None;
        rt.watched.clear();
        if let Some(outbox) = rt.outbox.as_mut() {
            let _ = outbox.disconnect(now);
            // Persist the disconnect to keep the state machine valid, then
            // drop the open outbox + registry with the stale cache below.
            let _ = outbox.save();
        }
        rt.outbox = None;
        rt.docs = None;
        rt.outbox_path = None;
        rt.docs_dir = None;
        status_of(&rt)
    };
    let sync_dir = vault_path.join(".znotes").join("sync");
    let outbox_path = sync_dir.join(OUTBOX_FILE);
    let docs_dir = sync_dir.join(DOCS_DIR);
    // Drop the queued ops and only the `note-*.bin` document mirrors; the
    // whole-vault record (`vault-sync.json`) lives beside them and stays.
    let _ = std::fs::remove_file(&outbox_path);
    clear_legacy_note_mirrors(&docs_dir);
    status
}

/// Remove `note-*.bin` mirrors from `docs_dir` (the legacy per-document CRDT
/// cache), leaving unrelated files alone.
fn clear_legacy_note_mirrors(docs_dir: &Path) {
    if let Ok(entries) = std::fs::read_dir(docs_dir) {
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            if name.starts_with("note-") && name.ends_with(".bin") {
                let _ = std::fs::remove_file(entry.path());
            }
        }
    }
}

/// Configure and start the sync session for the open vault.
///
/// `server_url` must be a `ws://` or `wss://` URL. The `token` is kept in
/// memory only. Reconnecting while a session is already live updates the
/// configuration and restarts the supervisor (idempotent for a double-click).
#[tauri::command]
pub fn sync_connect(
    app: AppHandle,
    state: State<'_, AppState>,
    server_url: String,
    token: String,
) -> Result<SyncStatusDto, AppError> {
    let server_url = server_url.trim().to_string();
    let token = token.trim().to_string();
    if server_url.is_empty() {
        return Err(AppError::new(
            ErrorCode::InvalidQuery,
            "sync server URL must not be blank",
        ));
    }
    if token.is_empty() {
        return Err(AppError::new(
            ErrorCode::InvalidQuery,
            "sync token must not be blank",
        ));
    }
    // Validate the URL shape before touching any state so a typo leaves the
    // previous session alone.
    parse_server_url(&server_url)
        .map_err(|error| AppError::new(ErrorCode::InvalidQuery, error.to_string()))?;

    // Whole-vault sync is the only server channel once its first sync finished:
    // an account login flow that still calls `sync_connect` must not start a
    // `/sync` supervisor (which would push `note-<id>` writes the snapshot does
    // not map). Return the current (offline) status without connecting.
    if vault_whole_sync_active(&state) {
        let status = {
            let rt = lock_runtime();
            status_of(&rt)
        };
        emit_status(&app, &status);
        return Ok(status);
    }

    let now = now_unix();
    let status = {
        let mut rt = lock_runtime();
        ensure_runtime(&mut rt, &state)?;
        rt.server_url = Some(server_url.clone());
        rt.token = Some(token);

        let outbox = rt.outbox.as_mut().expect("the outbox was initialized above");
        // `Connect` is a no-op while already connecting/syncing, so calling it
        // unconditionally also covers the "reconnect" and "reload" paths.
        outbox
            .apply(SyncEvent::Connect, now)
            .map_err(map_store_error)?;

        start_worker(&mut rt, &app)?;
        status_of(&rt)
    };

    emit_status(&app, &status);
    Ok(status)
}

/// Return a snapshot of the current sync state.
#[tauri::command]
pub fn sync_status() -> Result<SyncStatusDto, AppError> {
    let rt = lock_runtime();
    Ok(status_of(&rt))
}

/// Retry immediately: reconnect/flush without waiting for the backoff timer.
#[tauri::command]
pub fn sync_now(app: AppHandle, state: State<'_, AppState>) -> Result<SyncStatusDto, AppError> {
    if vault_whole_sync_active(&state) {
        let status = {
            let rt = lock_runtime();
            status_of(&rt)
        };
        emit_status(&app, &status);
        return Ok(status);
    }
    let now = now_unix();
    let status = {
        let mut rt = lock_runtime();
        if rt.outbox.is_none() || rt.server_url.is_none() || rt.token.is_none() {
            return Err(AppError::new(
                ErrorCode::InvalidQuery,
                "同步尚未配置：请先设置服务器地址与令牌",
            ));
        }

        if let Some(outbox) = rt.outbox.as_mut() {
            match outbox.state().phase() {
                SyncPhase::Error => {
                    outbox.retry(now).map_err(map_store_error)?;
                }
                SyncPhase::Offline => {
                    outbox
                        .apply(SyncEvent::Connect, now)
                        .map_err(map_store_error)?;
                }
                SyncPhase::Idle | SyncPhase::Connecting | SyncPhase::Syncing => {}
            }
        }

        start_worker(&mut rt, &app)?;
        status_of(&rt)
    };

    emit_status(&app, &status);
    Ok(status)
}

/// Stop the session. Queued edits are kept for the next connect.
#[tauri::command]
pub fn sync_disconnect(app: AppHandle) -> Result<SyncStatusDto, AppError> {
    let now = now_unix();
    let status = {
        let mut rt = lock_runtime();
        stop_worker(&mut rt);
        rt.token = None;
        rt.server_url = None;
        if let Some(outbox) = rt.outbox.as_mut() {
            outbox.disconnect(now).map_err(map_store_error)?;
        }
        status_of(&rt)
    };

    emit_status(&app, &status);
    Ok(status)
}

/* -------------------------------------------------------------------------- */
/* Producer seam                                                               */
/* -------------------------------------------------------------------------- */

/// Queue one local update for delivery and return the refreshed status.
///
/// The write path calls this once CRDT integration produces document updates;
/// exposing it here keeps queueing and status in one place. It does not start a
/// session (a queued edit while offline is normal).
pub fn enqueue_local_op(
    state: &AppState,
    doc_id: &str,
    payload: Vec<u8>,
) -> Result<SyncStatusDto, AppError> {
    if doc_id.trim().is_empty() {
        return Err(AppError::new(
            ErrorCode::InvalidQuery,
            "sync update must name a document",
        ));
    }
    // Whole-vault sync active: the legacy queue is ignored (no outbox write).
    if vault_whole_sync_active(state) {
        let rt = lock_runtime();
        return Ok(status_of(&rt));
    }
    let now = now_unix();

    let mut rt = lock_runtime();
    ensure_runtime(&mut rt, state)?;
    let outbox = rt.outbox.as_mut().expect("the outbox was initialized above");
    outbox
        .enqueue(doc_id.to_string(), payload, now)
        .map_err(map_store_error)?;
    Ok(status_of(&rt))
}

/* -------------------------------------------------------------------------- */
/* Watching the open note (N86)                                                */
/* -------------------------------------------------------------------------- */

/// Whether `doc_id` may be opened as a `/sync` session.
///
/// The same rule the server and `/collab` apply: a bounded, path-free id.
fn valid_session_doc_id(doc_id: &str) -> bool {
    !doc_id.is_empty()
        && doc_id.len() <= 128
        && doc_id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b':'))
}

/// Subscribe the document the editor is showing to its live `/sync` session.
///
/// This is what lets a *reader* see a peer's typing: without it only documents
/// with queued local work ever open a socket, and the server fans an applied
/// update out to the live sockets of its document. The record is in memory and
/// needs no configured server: an offline watch simply takes effect when the
/// session reconnects. Opening the same document twice is a no-op.
#[tauri::command]
pub fn sync_watch_doc(
    state: State<'_, AppState>,
    doc_id: String,
) -> Result<SyncStatusDto, AppError> {
    let doc_id = doc_id.trim().to_string();
    if !valid_session_doc_id(&doc_id) {
        return Err(AppError::new(ErrorCode::InvalidQuery, "同步文档标识不正确"));
    }
    if vault_whole_sync_active(&state) {
        let rt = lock_runtime();
        return Ok(status_of(&rt));
    }
    let mut rt = lock_runtime();
    ensure_runtime(&mut rt, &state)?;
    rt.watch(&doc_id);
    Ok(status_of(&rt))
}

/// Stop watching a document (the note was closed or another one was opened).
///
/// The session is released on the supervisor's next tick, so the closed note
/// stops receiving immediately; queued work for that document is still
/// delivered, which is why the socket lives until its outbox path is empty.
#[tauri::command]
pub fn sync_unwatch_doc(doc_id: String) -> Result<SyncStatusDto, AppError> {
    let doc_id = doc_id.trim().to_string();
    if !valid_session_doc_id(&doc_id) {
        return Err(AppError::new(ErrorCode::InvalidQuery, "同步文档标识不正确"));
    }
    let mut rt = lock_runtime();
    rt.unwatch(&doc_id);
    Ok(status_of(&rt))
}

/* -------------------------------------------------------------------------- */
/* Remote updates from the collaboration channel (N86)                         */
/* -------------------------------------------------------------------------- */

/// What one remote update did to the local replica.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AppliedRemoteUpdate {
    /// The CRDT document that received the update (`note-<id>`).
    pub doc_id: String,
    /// The numeric note id the document names, when it names one.
    pub note_id: Option<i64>,
    /// Whether the merged text actually changed. A replayed or duplicate
    /// update applies as a no-op and reports `false`.
    pub changed: bool,
}

/// Apply one document update that arrived over the collaboration socket.
///
/// This deliberately reuses the *same* pipeline the sync supervisor runs for an
/// update drained off a `/sync` socket:
///
/// * the local [`DocRegistry`] is authoritative, so a later flush of a local
///   save never loses the text a collaborator just wrote;
/// * the merged state is persisted to `<vault>/.znotes/sync/docs/<id>.bin`, so a
///   restart can rebuild the registry;
/// * a changed note body is written back to the note's SQLite copy, which is
///   what the UI re-reads.
///
/// The caller announces a change with the `sync:doc-update` event (the existing
/// N83 contract), so the shell refresh path is shared too.
pub fn apply_remote_update(
    state: &AppState,
    doc_id: &str,
    update: &[u8],
) -> Result<AppliedRemoteUpdate, AppError> {
    if doc_id.trim().is_empty() || update.is_empty() {
        return Err(AppError::new(
            ErrorCode::InvalidQuery,
            "a collaboration update must name a document and carry bytes",
        ));
    }
    let (changed, text, db_path) = {
        let mut rt = lock_runtime();
        ensure_runtime(&mut rt, state)?;
        let db_path = rt.db_path.clone();
        let docs_dir = rt.docs_dir.clone();
        let docs = rt.docs.as_mut().expect("the document store was initialized");
        if !docs.contains(doc_id) {
            docs.create(doc_id);
        }
        let before = docs.text(doc_id).ok();
        docs.apply_update(doc_id, update).map_err(|error| {
            AppError::with_detail(
                ErrorCode::Internal,
                "协作更新无法应用",
                error.to_string(),
            )
        })?;
        let after = docs.text(doc_id).ok();
        let changed = after != before;
        if changed {
            if let Some(dir) = docs_dir.as_deref() {
                persist_doc(dir, docs, doc_id);
            }
        }
        (changed, after, db_path)
    };
    // Filesystem and SQLite work happens outside the lock: neither should block
    // a status read.
    let note_id = note_id_from_doc(doc_id);
    if changed {
        if let (Some(db_path), Some(text)) = (db_path.as_deref(), text.as_deref()) {
            persist_note_body(db_path, doc_id, text);
        }
    }
    Ok(AppliedRemoteUpdate {
        doc_id: doc_id.to_string(),
        note_id,
        changed,
    })
}

/// Record a locally saved note body as a sync update (N83 write path).
///
/// The note body is laid into the document's CRDT text field; the resulting
/// `yrs` update is enqueued for delivery. When the text already matches (a
/// no-op save, or an echo) nothing is queued, so a save never writes twice.
#[tauri::command]
pub fn sync_apply_local_note(
    app: AppHandle,
    state: State<'_, AppState>,
    note_id: i32,
    markdown: String,
) -> Result<SyncStatusDto, AppError> {
    // Whole-vault sync active: a save is carried by the vault live channel, so
    // this legacy path must neither touch the CRDT registry nor the outbox.
    if vault_whole_sync_active(&state) {
        let status = {
            let rt = lock_runtime();
            status_of(&rt)
        };
        emit_status(&app, &status);
        return Ok(status);
    }
    let doc_id = doc_for_note(i64::from(note_id));
    let now = now_unix();

    let status = {
        let mut rt = lock_runtime();
        ensure_runtime(&mut rt, &state)?;
        let docs_dir = rt.docs_dir.clone();
        let docs = rt.docs.as_mut().expect("the document store was initialized");
        let update = set_doc_text(docs, &doc_id, &markdown);
        if let Some(bytes) = update {
            if let Some(dir) = docs_dir.as_deref() {
                persist_doc(dir, docs, &doc_id);
            }
            let outbox = rt.outbox.as_mut().expect("the outbox was initialized");
            outbox
                .enqueue(doc_id.clone(), bytes, now)
                .map_err(map_store_error)?;
        }
        status_of(&rt)
    };

    emit_status(&app, &status);
    Ok(status)
}

/* -------------------------------------------------------------------------- */
/* Publishing a note before it is shared (N94)                                 */
/* -------------------------------------------------------------------------- */

/// How long "ensure published" waits for the supervisor to deliver the queued
/// full update before reporting the note as not yet synced.
const PUBLISH_WAIT: Duration = Duration::from_secs(12);
/// Poll interval while waiting for delivery.
const PUBLISH_POLL: Duration = Duration::from_millis(80);

/// The one human sentence shown when a note cannot be pushed to the server
/// before a share is minted. The frontend mirrors this wording, but the host is
/// authoritative so a non-UI caller gets the same message.
pub const NOTE_NOT_SYNCED_MESSAGE: &str = "这篇笔记还没有同步到服务器，连接同步后再试";

/// What ensuring a note is on the server did (N94).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Type)]
#[serde(rename_all = "snake_case")]
pub enum PublishOutcomeDto {
    /// The server already had this note; nothing extra was queued.
    AlreadyPublished,
    /// A full state update was queued and delivered just now.
    Pushed,
    /// The note could not be delivered (no session, or delivery failed).
    NotSynced,
}

/// Answer to [`sync_ensure_note_published`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Type)]
pub struct PublishNoteResult {
    /// What happened.
    pub outcome: PublishOutcomeDto,
    /// The document the call concerned (`note-<id>`).
    pub doc_id: String,
    /// One human sentence for the not-synced case; empty otherwise.
    pub message: String,
}

impl PublishNoteResult {
    fn new(outcome: PublishOutcomeDto, doc_id: &str) -> Self {
        let message = if outcome == PublishOutcomeDto::NotSynced {
            NOTE_NOT_SYNCED_MESSAGE.to_string()
        } else {
            String::new()
        };
        Self {
            outcome,
            doc_id: doc_id.to_string(),
            message,
        }
    }
}

/// Read a note's full Markdown body straight from the vault's SQLite copy.
///
/// A note's canonical local state after an autosave is the single paragraph
/// `save_note_body` writes, so concatenating the block contents rebuilds the
/// exact body the sync write path uses. Reading here (rather than trusting a
/// value from the webview) keeps the pushed document equal to the saved note.
fn read_note_markdown(db_path: &Path, note_id: i64) -> Result<String, AppError> {
    let conn = znotes_core::db::open_db(db_path.to_string_lossy().as_ref()).map_err(|error| {
        AppError::with_detail(ErrorCode::Io, "无法读取本地笔记库", error.to_string())
    })?;
    let note = znotes_core::note::get_note(&conn, note_id).map_err(|error| {
        AppError::with_detail(ErrorCode::NotFound, "找不到这篇笔记", error.to_string())
    })?;
    Ok(note
        .blocks
        .iter()
        .map(|block| block.content.as_str())
        .collect())
}

/// Lay `markdown` into the shared registry and, when the registry did not
/// already hold exactly that text, enqueue the document's *whole* state.
///
/// Returns `(queued, pending)`:
/// * `queued` — a full update was enqueued this call;
/// * `pending` — the outbox already carried an op for this document.
///
/// A document the registry already matches (the note went through the sync
/// pipeline and no local change is waiting) enqueues nothing, so a repeated
/// share never re-pushes. A local-only note (never seen by the registry) or one
/// whose saved body differs from the registry yields a full-state update, which
/// an empty server replica can apply from scratch — this is what fixes the
/// "document not found" share failure.
fn queue_publish_if_needed(
    docs: &mut DocRegistry,
    outbox: &mut SyncOutbox,
    docs_dir: Option<&Path>,
    doc_id: &str,
    markdown: &str,
    now: i64,
) -> Result<(bool, bool), AppError> {
    let text_matches = docs
        .text(doc_id)
        .map(|current| current == markdown)
        .unwrap_or(false);
    let pending = outbox.queue().ops().iter().any(|op| op.doc_id() == doc_id);
    if text_matches {
        return Ok((false, pending));
    }

    set_doc_text(docs, doc_id, markdown);
    if let Some(dir) = docs_dir {
        persist_doc(dir, docs, doc_id);
    }
    let full = docs.full_update(doc_id).map_err(|error| {
        AppError::with_detail(ErrorCode::Internal, "无法生成笔记同步数据", error.to_string())
    })?;
    outbox
        .enqueue(doc_id.to_string(), full, now)
        .map_err(map_store_error)?;
    Ok((true, pending))
}

/// Decide the immediate outcome, if any, before waiting for delivery.
///
/// `None` means "queued work can still be delivered — go wait for it". Offline
/// or unconfigured sessions, and a note the server already holds, resolve
/// without waiting.
fn decide_publish(
    configured: bool,
    queued: bool,
    pending: bool,
    phase: SyncPhase,
) -> Option<PublishOutcomeDto> {
    if !configured || matches!(phase, SyncPhase::Offline | SyncPhase::Error) {
        Some(PublishOutcomeDto::NotSynced)
    } else if !queued && !pending {
        Some(PublishOutcomeDto::AlreadyPublished)
    } else {
        None
    }
}

/// Wait until the outbox no longer carries an op for `doc_id` (delivered) or the
/// session stops making progress (failed/offline) / the deadline passes.
async fn wait_for_doc_delivery(doc_id: &str, timeout: Duration, poll: Duration) -> bool {
    let deadline = Instant::now() + timeout;
    loop {
        {
            let rt = lock_runtime();
            let Some(outbox) = rt.outbox.as_ref() else {
                return false;
            };
            let pending = outbox.queue().ops().iter().any(|op| op.doc_id() == doc_id);
            if !pending {
                return true;
            }
            if matches!(outbox.state().phase(), SyncPhase::Offline | SyncPhase::Error) {
                return false;
            }
        }
        if Instant::now() >= deadline {
            return false;
        }
        tokio::time::sleep(poll).await;
    }
}

/// Ensure a note lives on the sync server before a share link is created (N94).
///
/// The share API refuses a document the server has never seen (`document not
/// found`), and a note saved before signing in is never uploaded because its
/// text never changes afterwards. This path closes that gap:
///
/// * the note's saved body is laid into the same `yrs` document registry the
///   sync pipeline uses (no second store);
/// * when the document is missing locally or differs from the registry, its
///   **full** state is queued once (`docs.full_update`) so an empty server can
///   apply it; a note the registry already matches is not re-pushed;
/// * the call then waits for the supervisor to deliver it, so the subsequent
///   share POST sees the document.
///
/// Offline / failed delivery returns [`PublishOutcomeDto::NotSynced`] with a
/// plain-language message instead of surfacing the raw server error; the queued
/// update stays in the outbox and delivers on the next connection.
#[tauri::command]
pub async fn sync_ensure_note_published(
    app: AppHandle,
    state: State<'_, AppState>,
    note_id: i32,
) -> Result<PublishNoteResult, AppError> {
    let doc_id = doc_for_note(i64::from(note_id));
    if vault_whole_sync_active(&state) {
        // The whole-vault snapshot already owns publication: nothing to queue
        // on the legacy `/sync` channel. Report "already published" when the
        // vault record exists, otherwise let the caller show its not-synced hint.
        let outcome = if super::vault_sync::vault_sync_initialized(&state) {
            PublishOutcomeDto::AlreadyPublished
        } else {
            PublishOutcomeDto::NotSynced
        };
        return Ok(PublishNoteResult::new(outcome, &doc_id));
    }
    let now = now_unix();

    let immediate = {
        let mut rt = lock_runtime();
        ensure_runtime(&mut rt, &state)?;

        let configured = rt.server_url.is_some() && rt.token.is_some();
        let db_path = rt.db_path.clone().ok_or_else(|| {
            AppError::new(ErrorCode::Internal, "vault 尚未打开，无法读取笔记")
        })?;
        let markdown = read_note_markdown(&db_path, i64::from(note_id))?;

        let docs_dir = rt.docs_dir.clone();
        // Split the two stores out of the guard at once: re-borrowing them
        // through `rt` would take the whole guard mutably twice.
        let SyncRuntime { outbox, docs, .. } = &mut *rt;
        let outbox = outbox
            .as_mut()
            .expect("the outbox was initialized above");
        let docs = docs.as_mut().expect("the document store was initialized");

        let (queued, pending) =
            queue_publish_if_needed(docs, outbox, docs_dir.as_deref(), &doc_id, &markdown, now)?;
        let phase = outbox.state().phase();
        decide_publish(configured, queued, pending, phase)
    };

    if let Some(outcome) = immediate {
        return Ok(PublishNoteResult::new(outcome, &doc_id));
    }

    // Make sure a supervisor is actually driving the outbox: a queued update
    // with no worker would never leave the machine.
    {
        let mut rt = lock_runtime();
        if rt.worker.is_none() {
            let _ = start_worker(&mut rt, &app);
        }
    }

    let delivered = wait_for_doc_delivery(&doc_id, PUBLISH_WAIT, PUBLISH_POLL).await;
    let status = {
        let rt = lock_runtime();
        status_of(&rt)
    };
    emit_status(&app, &status);
    let outcome = if delivered {
        PublishOutcomeDto::Pushed
    } else {
        PublishOutcomeDto::NotSynced
    };
    Ok(PublishNoteResult::new(outcome, &doc_id))
}

/* -------------------------------------------------------------------------- */
/* Supervisor                                                                  */
/* -------------------------------------------------------------------------- */

fn stop_worker(rt: &mut SyncRuntime) {
    if let Some(worker) = rt.worker.take() {
        worker.stop.store(true, Ordering::Relaxed);
    }
}

fn start_worker(rt: &mut SyncRuntime, app: &AppHandle) -> Result<(), AppError> {
    let outbox_path = rt
        .outbox_path
        .clone()
        .ok_or_else(|| AppError::new(ErrorCode::Internal, "sync outbox path is not configured"))?;
    let server_url = rt
        .server_url
        .clone()
        .ok_or_else(|| AppError::new(ErrorCode::InvalidQuery, "sync server URL is not configured"))?;
    let token = rt
        .token
        .clone()
        .ok_or_else(|| AppError::new(ErrorCode::InvalidQuery, "sync token is not configured"))?;
    let endpoint = parse_server_url(&server_url)
        .map_err(|error| AppError::new(ErrorCode::InvalidQuery, error.to_string()))?;
    let docs_dir = rt.docs_dir.clone();
    let db_path = rt.db_path.clone();

    stop_worker(rt);
    let generation = next_generation();
    rt.generation = generation;
    let stop = Arc::new(AtomicBool::new(false));
    rt.worker = Some(WorkerHandle {
        stop: Arc::clone(&stop),
    });

    let app = app.clone();
    // A failed spawn leaves the session in `connecting`; the next `sync_now`
    // retries. Thread creation failure is not a data-loss condition.
    let _ = std::thread::Builder::new()
        .name("znotes-sync".to_string())
        .spawn(move || {
            supervisor_loop(
                app,
                generation,
                stop,
                outbox_path,
                endpoint,
                token,
                docs_dir,
                db_path,
            )
        });
    Ok(())
}

/// Snapshot of everything the supervisor needs to decide its next step.
struct Step {
    phase: SyncPhase,
    pending: usize,
    /// Documents that need a live session: queued work first, then the ones the
    /// editor is watching (see [`merge_session_docs`]).
    docs: Vec<SessionDoc>,
    retry_due: bool,
}

impl Step {
    /// The document ids a session may stay open for.
    fn doc_ids(&self) -> Vec<String> {
        self.docs.iter().map(|doc| doc.doc_id.clone()).collect()
    }
}

/// Union the outbox's documents with the watched ones, each with the local
/// state vector to announce.
///
/// Order is stable (sorted, deduplicated) so a tick's session set only changes
/// when the outbox or the watch set really changed. A document the local
/// registry has never seen announces an empty vector, which is exactly the
/// bootstrap an observing device needs; one it already holds announces its
/// vector so the server sends only the frames this replica is missing.
fn merge_session_docs(
    queued: impl IntoIterator<Item = String>,
    watched: &[String],
    docs: Option<&DocRegistry>,
) -> Vec<SessionDoc> {
    let mut doc_ids: Vec<String> = queued.into_iter().collect();
    doc_ids.extend(watched.iter().cloned());
    doc_ids.sort();
    doc_ids.dedup();
    doc_ids
        .into_iter()
        .map(|doc_id| {
            let state_vector = docs
                .and_then(|docs| docs.state_vector(&doc_id).ok())
                .unwrap_or_default();
            SessionDoc {
                doc_id,
                state_vector,
            }
        })
        .collect()
}

fn read_step(generation: u64, outbox_path: &Path, now: i64) -> Option<Step> {
    let rt = lock_runtime();
    if rt.generation != generation || rt.outbox_path.as_deref() != Some(outbox_path) {
        return None;
    }
    let outbox = rt.outbox.as_ref()?;
    let queued: Vec<String> = outbox
        .queue()
        .ops()
        .iter()
        .map(|op| op.doc_id().to_string())
        .collect();
    let docs = merge_session_docs(queued, &rt.watched, rt.docs.as_ref());
    Some(Step {
        phase: outbox.state().phase(),
        pending: outbox.state().pending_ops() as usize,
        docs,
        retry_due: outbox.state().retry_due(now),
    })
}

#[allow(clippy::too_many_arguments)]
fn supervisor_loop(
    app: AppHandle,
    generation: u64,
    stop: Arc<AtomicBool>,
    outbox_path: PathBuf,
    endpoint: ServerEndpoint,
    token: String,
    docs_dir: Option<PathBuf>,
    db_path: Option<PathBuf>,
) {
    let mut next_health = 0_i64;
    let mut live: Option<LiveSession> = None;

    loop {
        if stop.load(Ordering::Relaxed) {
            return;
        }
        std::thread::sleep(TICK);
        if stop.load(Ordering::Relaxed) {
            return;
        }

        let now = now_unix();
        let Some(step) = read_step(generation, &outbox_path, now) else {
            return;
        };

        match step.phase {
            SyncPhase::Connecting => {
                if live.is_none() {
                    match make_live_transport(&endpoint, &token) {
                        Ok(transport) => live = Some(transport),
                        Err(message) => {
                            if !apply_event(generation, &outbox_path, SyncEvent::ConnectionLost {
                                message: Some(message),
                            }, now) {
                                return;
                            }
                            emit_current(&app);
                            continue;
                        }
                    }
                }
                // Establish the real sessions (or, with no desired document, at
                // least prove the host is reachable). Only a genuine success
                // yields `Connected`; any failure counts toward the backoff.
                let attempt: Result<(), String> = match live.as_mut() {
                    Some(transport) if !step.docs.is_empty() => prepare_step(transport, &step),
                    _ => probe_server(&endpoint),
                };
                match attempt {
                    Ok(()) => {
                        if !apply_event(generation, &outbox_path, connection_attempt_event(&Ok(())), now) {
                            return;
                        }
                        next_health = now + HEALTH_INTERVAL_SECS;
                        emit_current(&app);
                    }
                    Err(message) => {
                        if !apply_event(generation, &outbox_path, connection_attempt_event(&Err(message)), now) {
                            return;
                        }
                        live = None;
                        emit_current(&app);
                    }
                }
            }
            SyncPhase::Syncing => {
                // Keep the session set in step with the outbox *and* the open
                // note before draining, so a peer's frames for a freshly watched
                // document are read in this same tick.
                if let Some(transport) = live.as_mut() {
                    if let Err(message) = prepare_step(transport, &step) {
                        if !apply_event(generation, &outbox_path, SyncEvent::ConnectionLost { message: Some(message) }, now) {
                            return;
                        }
                        live = None;
                        emit_current(&app);
                        continue;
                    }
                }
                if drain_remote(&app, generation, &outbox_path, live.as_mut(), docs_dir.as_deref(), db_path.as_deref()).is_err() {
                    if !apply_event(generation, &outbox_path, SyncEvent::ConnectionLost { message: None }, now) {
                        return;
                    }
                    live = None;
                    emit_current(&app);
                    continue;
                }
                if step.pending > 0 {
                    if let Err(()) = flush_live(generation, &outbox_path, now, live.as_mut()) {
                        return;
                    }
                    next_health = now + HEALTH_INTERVAL_SECS;
                    emit_current(&app);
                } else if now >= next_health {
                    next_health = now + HEALTH_INTERVAL_SECS;
                    if let Err(message) = keepalive(live.as_mut(), &endpoint) {
                        if !apply_event(generation, &outbox_path, SyncEvent::ConnectionLost { message: Some(message) }, now) {
                            return;
                        }
                        live = None;
                        emit_current(&app);
                    }
                }
            }
            SyncPhase::Idle => {
                // An open note keeps its socket here: with an empty outbox
                // nothing else would ever subscribe it, and a peer's typing
                // would never arrive.
                if let Some(transport) = live.as_mut() {
                    if let Err(message) = prepare_step(transport, &step) {
                        if !apply_event(generation, &outbox_path, SyncEvent::ConnectionLost { message: Some(message) }, now) {
                            return;
                        }
                        live = None;
                        emit_current(&app);
                        continue;
                    }
                }
                if drain_remote(&app, generation, &outbox_path, live.as_mut(), docs_dir.as_deref(), db_path.as_deref()).is_err() {
                    if !apply_event(generation, &outbox_path, SyncEvent::ConnectionLost { message: None }, now) {
                        return;
                    }
                    live = None;
                    emit_current(&app);
                    continue;
                }
                if now >= next_health {
                    next_health = now + HEALTH_INTERVAL_SECS;
                    if let Err(message) = keepalive(live.as_mut(), &endpoint) {
                        if !apply_event(generation, &outbox_path, SyncEvent::ConnectionLost { message: Some(message) }, now) {
                            return;
                        }
                        live = None;
                        emit_current(&app);
                    }
                }
            }
            SyncPhase::Offline | SyncPhase::Error => {
                // Not connected: release any sockets and wait for the retry.
                live = None;
                if step.retry_due {
                    let event = if step.phase == SyncPhase::Error {
                        SyncEvent::Retry
                    } else {
                        SyncEvent::Connect
                    };
                    if !apply_event(generation, &outbox_path, event, now) {
                        return;
                    }
                    emit_current(&app);
                }
            }
        }
    }
}

fn apply_event(generation: u64, outbox_path: &Path, event: SyncEvent, now: i64) -> bool {
    let mut rt = lock_runtime();
    if rt.generation != generation || rt.outbox_path.as_deref() != Some(outbox_path) {
        return false;
    }
    let Some(outbox) = rt.outbox.as_mut() else {
        return false;
    };
    outbox.apply(event, now).is_ok()
}

fn flush_live(
    generation: u64,
    outbox_path: &Path,
    now: i64,
    live: Option<&mut LiveSession>,
) -> Result<(), ()> {
    let Some(transport) = live else {
        return Err(());
    };
    let mut rt = lock_runtime();
    if rt.generation != generation || rt.outbox_path.as_deref() != Some(outbox_path) {
        return Err(());
    }
    let Some(outbox) = rt.outbox.as_mut() else {
        return Err(());
    };
    let _ = outbox.flush(transport.as_mut(), now);
    Ok(())
}

fn keepalive(
    live: Option<&mut LiveSession>,
    endpoint: &ServerEndpoint,
) -> Result<(), String> {
    match live {
        Some(transport) => transport.keepalive(),
        // No live socket (empty queue path): fall back to a cheap reachability
        // probe so a server that went away is still noticed.
        None => probe_server(endpoint),
    }
}

/// Bring the transport's sessions in line with `step`: open (or reuse) one per
/// desired document, then close every other.
///
/// Releasing first is what makes a closed note stop receiving on this tick;
/// preparing then subscribes the newly opened one in the same pass. Both halves
/// are idempotent, so a steady state costs one map lookup per document.
fn prepare_step(transport: &mut LiveSession, step: &Step) -> Result<(), String> {
    transport.release(&step.doc_ids());
    transport.prepare(&step.docs)
}

/// Drain inbound frames and apply them to the local document store. Returns
/// `Err(())` when the session dropped (the caller reconnects).
fn drain_remote(
    app: &AppHandle,
    generation: u64,
    outbox_path: &Path,
    live: Option<&mut LiveSession>,
    docs_dir: Option<&Path>,
    db_path: Option<&Path>,
) -> Result<(), ()> {
    let Some(transport) = live else {
        return Ok(());
    };
    let updates = match transport.poll_remote() {
        Ok(updates) => updates,
        Err(_) => return Err(()),
    };
    if updates.is_empty() {
        return Ok(());
    }

    // Apply under the lock, collecting what actually changed.
    let mut events: Vec<(String, String)> = Vec::new();
    {
        let mut rt = lock_runtime();
        if rt.generation != generation || rt.outbox_path.as_deref() != Some(outbox_path) {
            return Err(());
        }
        let Some(docs) = rt.docs.as_mut() else {
            return Ok(());
        };
        for update in updates {
            if !docs.contains(&update.doc_id) {
                docs.create(&update.doc_id);
            }
            let before = docs.text(&update.doc_id).ok();
            if docs.apply_update(&update.doc_id, &update.update).is_err() {
                continue;
            }
            let after = docs.text(&update.doc_id).ok();
            if after != before {
                if let Some(dir) = docs_dir {
                    persist_doc(dir, docs, &update.doc_id);
                }
                if let Some(text) = after {
                    events.push((update.doc_id, text));
                }
            }
        }
    }

    // Write-back + notification are done outside the lock: they touch SQLite
    // and the webview, neither of which should block a status read.
    for (doc_id, text) in events {
        if let Some(db_path) = db_path {
            persist_note_body(db_path, &doc_id, &text);
        }
        let payload = SyncDocUpdateDto {
            note_id: note_id_from_doc(&doc_id),
            doc_id,
        };
        let _ = app.emit(SYNC_DOC_EVENT, payload);
    }
    Ok(())
}

/* -------------------------------------------------------------------------- */
/* Reachability                                                                */
/* -------------------------------------------------------------------------- */

fn probe_server(endpoint: &ServerEndpoint) -> Result<(), String> {
    let addresses = (endpoint.host.as_str(), endpoint.port)
        .to_socket_addrs()
        .map_err(|error| format!("无法解析同步服务器地址：{error}"))?;

    let mut last_error = String::from("无法连接同步服务器");
    for address in addresses {
        match TcpStream::connect_timeout(&address, PROBE_TIMEOUT) {
            Ok(stream) => {
                drop(stream);
                return Ok(());
            }
            Err(error) => {
                last_error = format!("无法连接同步服务器 {address}：{error}");
            }
        }
    }
    Err(last_error)
}

/* -------------------------------------------------------------------------- */
/* Tests                                                                       */
/* -------------------------------------------------------------------------- */

#[cfg(test)]
mod tests {
    use super::*;

    /// A throwaway directory under the OS temp dir that removes itself on
    /// drop, so a failing or panicking test cannot leave junk behind.
    struct TempDirGuard {
        path: PathBuf,
    }

    impl TempDirGuard {
        fn new(path: PathBuf) -> Self {
            Self { path }
        }

        fn path(&self) -> &Path {
            &self.path
        }
    }

    impl std::ops::Deref for TempDirGuard {
        type Target = Path;

        fn deref(&self) -> &Path {
            &self.path
        }
    }

    impl Drop for TempDirGuard {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.path);
        }
    }

    #[test]
    fn server_url_validation_reuses_the_core_parser() {
        let ws = parse_server_url("ws://localhost:8080/sync?doc=x").unwrap();
        assert_eq!(ws.host, "localhost");
        assert_eq!(ws.port, 8080);

        let v6 = parse_server_url("ws://[::1]:9000").unwrap();
        assert_eq!(v6.host, "::1");
        assert_eq!(v6.port, 9000);

        assert!(parse_server_url("http://example.com").is_err());
        assert!(parse_server_url("ws://").is_err());
    }

    #[test]
    fn client_ids_are_stable_and_distinct() {
        let a = client_id_for("note-1");
        let b = client_id_for("note-1");
        let c = client_id_for("note-2");
        assert_eq!(a, b);
        assert_ne!(a, c);
        assert_ne!(a, 0);
    }

    #[test]
    fn doc_ids_round_trip_to_note_ids() {
        assert_eq!(doc_for_note(42), "note-42");
        assert_eq!(note_id_from_doc("note-42"), Some(42));
        assert_eq!(note_id_from_doc("share-doc"), None);
        assert_eq!(doc_file_name("note-42").as_deref(), Some("note-42.bin"));
        assert_eq!(doc_file_name("a/b"), None);
    }

    #[test]
    fn status_never_carries_the_token() {
        let state = SyncState::new();
        let status = SyncStatusDto::from_state(&state, Some("ws://localhost:8080".into()));
        assert_eq!(status.server_url.as_deref(), Some("ws://localhost:8080"));
        assert_eq!(status.phase, SyncPhaseDto::Offline);
        assert_eq!(status.pending_ops, 0);
    }

    #[test]
    fn the_watch_set_learns_and_forgets_idempotently() {
        let mut rt = SyncRuntime::default();
        assert!(rt.watch("note-1"));
        assert!(!rt.watch("note-1"), "watching twice is a no-op");
        assert!(rt.watch("note-2"));
        assert_eq!(rt.watched, vec!["note-1".to_string(), "note-2".to_string()]);

        assert!(rt.unwatch("note-1"));
        assert!(!rt.unwatch("note-1"), "unwatching twice is a no-op");
        assert_eq!(rt.watched, vec!["note-2".to_string()]);
        assert!(rt.unwatch("note-2"));
        assert!(rt.watched.is_empty());
    }

    #[test]
    fn session_docs_union_the_outbox_with_the_watched_note() {
        // Only note-1 has queued work; note-2 is merely on screen. Both need a
        // session, otherwise a reader that never saves stays mute.
        let mut docs = DocRegistry::new();
        docs.create_with_client_id("note-2", 9);
        docs.insert_text("note-2", 0, "本地已有内容")
            .expect("seed the local replica");

        let merged = merge_session_docs(
            vec!["note-1".to_string(), "note-1".to_string()],
            &["note-2".to_string(), "note-1".to_string()],
            Some(&docs),
        );
        assert_eq!(
            merged.iter().map(|doc| doc.doc_id.as_str()).collect::<Vec<_>>(),
            vec!["note-1", "note-2"],
            "sorted and deduplicated"
        );
        assert!(
            merged[0].state_vector.is_empty(),
            "a document this replica never saw announces an empty vector so the server sends it whole"
        );
        assert!(
            !merged[1].state_vector.is_empty(),
            "a replica that already holds content announces its vector and gets only the missing frames"
        );

        // No registry at all (before the outbox is opened) still names the
        // documents, with an empty bootstrap vector.
        let bare = merge_session_docs(Vec::<String>::new(), &["note-3".to_string()], None);
        assert_eq!(bare.len(), 1);
        assert_eq!(bare[0].doc_id, "note-3");
        assert!(bare[0].state_vector.is_empty());
    }

    #[test]
    fn watched_document_ids_follow_the_server_rule() {
        assert!(valid_session_doc_id("note-42"));
        assert!(valid_session_doc_id("share:a.b_c"));
        assert!(!valid_session_doc_id(""));
        assert!(!valid_session_doc_id("note/42"));
        assert!(!valid_session_doc_id(&"x".repeat(129)));
    }

    /* ------------------------------------------------------------------ */
    /* N94 — publishing a note before it is shared                        */
    /* ------------------------------------------------------------------ */

    fn temp_sync_dir(tag: &str) -> TempDirGuard {
        TempDirGuard::new(std::env::temp_dir().join(format!(
            "znotes-n94-{tag}-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|elapsed| elapsed.as_nanos())
                .unwrap_or(0)
        )))
    }

    #[test]
    fn publish_queues_a_full_update_for_a_local_only_note() {
        // A note saved before signing in: the registry has never seen it, so the
        // ensure path must queue its whole state — not a diff an empty server
        // cannot apply.
        let dir = temp_sync_dir("local-only");
        let docs_dir = dir.join("docs");
        let mut docs = DocRegistry::new();
        let mut outbox = SyncOutbox::open(dir.join("outbox.toml")).expect("open outbox");

        let (queued, pending) =
            queue_publish_if_needed(&mut docs, &mut outbox, Some(&docs_dir), "note-7", "第一行\n第二行", 0)
                .expect("queue publish");
        assert!(queued, "a local-only note must be pushed");
        assert!(!pending, "nothing was pending before");
        assert_eq!(outbox.queue().len(), 1);
        let op = &outbox.queue().ops()[0];
        assert_eq!(op.doc_id(), "note-7");

        // The queued bytes must let an empty replica reconstruct the body — the
        // property a diff cannot guarantee.
        let mut server = DocRegistry::new();
        server.create("note-7");
        server
            .apply_update("note-7", &op.segments()[0])
            .expect("apply the pushed update to an empty server replica");
        assert_eq!(server.text("note-7").expect("server text"), "第一行\n第二行");

        let _ = std::fs::remove_dir_all(dir.path());
    }

    #[test]
    fn publish_is_a_no_op_for_an_already_synced_note() {
        // The same note went through the sync pipeline: the registry already
        // holds its body and nothing is queued, so a share must not re-push.
        let dir = temp_sync_dir("already-synced");
        let mut docs = DocRegistry::new();
        docs.create_with_client_id("note-7", 21);
        docs.insert_text("note-7", 0, "已同步的内容")
            .expect("seed the registry");
        let mut outbox = SyncOutbox::open(dir.join("outbox.toml")).expect("open outbox");

        let (queued, pending) =
            queue_publish_if_needed(&mut docs, &mut outbox, None, "note-7", "已同步的内容", 0)
                .expect("queue publish");
        assert!(!queued, "an already-synced note must not be pushed again");
        assert!(!pending);
        assert!(outbox.queue().is_empty(), "no extra outbox entry");

        let _ = std::fs::remove_dir_all(dir.path());
    }

    #[test]
    fn publish_does_not_double_queue_work_that_is_still_pending() {
        // A save that has not been delivered yet left the registry matching the
        // note body with its op still in the outbox. Ensuring publish must not
        // add another full update; it only needs to wait for the pending one.
        let dir = temp_sync_dir("still-pending");
        let mut docs = DocRegistry::new();
        docs.create_with_client_id("note-7", 22);
        docs.insert_text("note-7", 0, "待发送")
            .expect("seed the registry");
        let mut outbox = SyncOutbox::open(dir.join("outbox.toml")).expect("open outbox");
        outbox
            .enqueue("note-7", docs.full_update("note-7").expect("full update"), 0)
            .expect("seed pending op");

        let (queued, pending) =
            queue_publish_if_needed(&mut docs, &mut outbox, None, "note-7", "待发送", 0)
                .expect("queue publish");
        assert!(!queued, "text matched, so nothing new is queued");
        assert!(pending, "the existing op is reported as pending");
        assert_eq!(outbox.queue().len(), 1, "the pending op is untouched");

        let _ = std::fs::remove_dir_all(dir.path());
    }

    #[test]
    fn decide_publish_blocks_offline_and_skips_a_synced_note() {
        // No session configured → human "not synced" outcome.
        assert_eq!(
            decide_publish(false, false, false, SyncPhase::Idle),
            Some(PublishOutcomeDto::NotSynced)
        );
        // Offline / errored → still not synced, even if we just queued.
        assert_eq!(
            decide_publish(true, true, false, SyncPhase::Offline),
            Some(PublishOutcomeDto::NotSynced)
        );
        assert_eq!(
            decide_publish(true, true, false, SyncPhase::Error),
            Some(PublishOutcomeDto::NotSynced)
        );
        // Connected, nothing new and nothing pending → already on the server.
        assert_eq!(
            decide_publish(true, false, false, SyncPhase::Idle),
            Some(PublishOutcomeDto::AlreadyPublished)
        );
        // Connected with queued or pending work → wait for delivery.
        assert_eq!(decide_publish(true, true, false, SyncPhase::Idle), None);
        assert_eq!(decide_publish(true, false, true, SyncPhase::Syncing), None);
    }

    #[test]
    fn publish_result_carries_the_human_message_only_when_not_synced() {
        let blocked = PublishNoteResult::new(PublishOutcomeDto::NotSynced, "note-7");
        assert_eq!(blocked.message, NOTE_NOT_SYNCED_MESSAGE);
        assert!(blocked.message.contains("还没有同步到服务器"));
        let pushed = PublishNoteResult::new(PublishOutcomeDto::Pushed, "note-7");
        assert!(pushed.message.is_empty());
    }

    /// End-to-end check of the real socket transport against a tiny in-process
    /// server: a local update reaches the "server", and the server's initial
    /// `Update` is surfaced for local application (remote reflow).
    #[test]
    fn socket_transport_round_trips_updates_with_a_local_server() {
        use std::sync::mpsc;
        use znotes_core::transport::Scheme;
        use futures_util::{SinkExt, StreamExt};

        let (ready_tx, ready_rx) = mpsc::channel::<u16>();
        let received = Arc::new(Mutex::new(Vec::<Vec<u8>>::new()));
        let received_server = Arc::clone(&received);

        let server = std::thread::spawn(move || {
            let runtime = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .expect("server runtime");
            runtime.block_on(async move {
                let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
                    .await
                    .expect("bind");
                let port = listener.local_addr().expect("addr").port();
                ready_tx.send(port).expect("report port");
                let Ok((stream, _)) = listener.accept().await else {
                    return;
                };
                let Ok(mut ws) = tokio_tungstenite::accept_async(stream).await else {
                    return;
                };
                let remote = encode(&SyncMessage::update("note-1", b"remote".to_vec()))
                    .expect("encode remote");
                let ack = encode(&SyncMessage::Ack(znotes_sync::Ack::new(
                    "note-1",
                    Vec::new(),
                )))
                .expect("encode ack");
                while let Some(Ok(frame)) = ws.next().await {
                    match frame {
                        Message::Binary(data) => match decode(&data) {
                            Ok(SyncMessage::Hello(_)) => {
                                let _ = ws.send(Message::binary(remote.clone())).await;
                                let _ = ws.send(Message::binary(ack.clone())).await;
                            }
                            Ok(SyncMessage::Update(message)) => {
                                received_server
                                    .lock()
                                    .expect("received lock")
                                    .push(message.update);
                                let _ = ws.send(Message::binary(ack.clone())).await;
                            }
                            Ok(SyncMessage::Ping { nonce }) => {
                                if let Ok(pong) = encode(&SyncMessage::Pong { nonce }) {
                                    let _ = ws.send(Message::binary(pong)).await;
                                }
                            }
                            _ => {}
                        },
                        Message::Close(_) => break,
                        _ => {}
                    }
                }
            });
        });

        let port = ready_rx
            .recv_timeout(Duration::from_secs(5))
            .expect("server ready");
        let endpoint = ServerEndpoint {
            scheme: Scheme::Ws,
            host: "127.0.0.1".into(),
            port,
        };
        let mut transport = SocketTransport::new(&endpoint, "test-token").expect("transport");

        // Handshake: the server's initial Update is stashed and returned here.
        transport
            .prepare(&[SessionDoc {
                doc_id: "note-1".to_string(),
                state_vector: Vec::new(),
            }])
            .expect("prepare session");
        let remote = transport.poll_remote().expect("poll remote");
        assert_eq!(remote.len(), 1);
        assert_eq!(remote[0].doc_id, "note-1");
        assert_eq!(remote[0].update, b"remote".to_vec());

        // A local edit is delivered to the server.
        transport.send("note-1", b"local-edit").expect("send update");
        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        loop {
            if received
                .lock()
                .expect("received lock")
                .iter()
                .any(|update| update == b"local-edit")
            {
                break;
            }
            assert!(
                std::time::Instant::now() <= deadline,
                "server never received the update"
            );
            std::thread::sleep(Duration::from_millis(20));
        }

        drop(transport);
        let _ = server.join();
    }

    #[test]
    fn collaboration_update_reaches_the_sync_registry_and_the_note_body() {
        // N86: an update a peer sent over the collaboration socket must go
        // through the same pipeline a `/sync` update does — the local registry
        // (so a later local flush cannot lose it) and the note's SQLite body
        // (which is what the editor re-reads).
        let dir = TempDirGuard::new(std::env::temp_dir().join(format!(
            "znotes-n86-collab-apply-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|elapsed| elapsed.as_nanos())
                .unwrap_or(0)
        )));
        let db_path = dir.join(".znotes").join("index.db");
        let note_id = {
            let conn = znotes_core::db::open_db(&db_path).expect("open the index database");
            znotes_core::note::create_note(&conn, None, "协作笔记", Some("第一行"))
                .expect("create the note")
                .node
                .id
        };
        let vault = crate::state::VaultPaths {
            vault_path: dir.path().to_path_buf(),
            db_path: db_path.clone(),
            notes_dir: "notes".to_string(),
            capture_dir: "inbox".to_string(),
        };
        let state = crate::state::AppState::default();
        state.set_vault(vault);

        let doc_id = doc_for_note(note_id);
        let mut peer = DocRegistry::new();
        peer.create_with_client_id(doc_id.clone(), 7);
        let update = peer
            .append_text(&doc_id, "第二行\n")
            .expect("encode the peer update");

        let applied = apply_remote_update(&state, &doc_id, &update).expect("apply the update");
        assert_eq!(applied.note_id, Some(note_id));
        assert_eq!(applied.doc_id, doc_id);
        assert!(applied.changed, "the first update must change the body");

        let replayed = apply_remote_update(&state, &doc_id, &update).expect("replay");
        assert!(
            !replayed.changed,
            "a replayed CRDT update is a no-op, not a second write"
        );

        let conn = znotes_core::db::open_db(&db_path).expect("reopen the index database");
        let note = znotes_core::note::get_note(&conn, note_id).expect("read the note");
        let body: String = note
            .blocks
            .iter()
            .map(|block| block.content.as_str())
            .collect();
        // The registry started empty (this test never recorded a local save), so
        // the merged text is exactly the peer's update.
        assert_eq!(body, "第二行\n");
        drop(conn);
        let _ = std::fs::remove_dir_all(dir.path());
    }

    #[test]
    fn prepare_fails_when_no_server_is_listening() {
        use znotes_core::transport::Scheme;

        // Grab a free port, then release it so nothing is listening there.
        let probe = std::net::TcpListener::bind("127.0.0.1:0").expect("probe bind");
        let port = probe.local_addr().expect("probe addr").port();
        drop(probe);

        let endpoint = ServerEndpoint {
            scheme: Scheme::Ws,
            host: "127.0.0.1".into(),
            port,
        };
        let mut transport = SocketTransport::new(&endpoint, "test-token").expect("transport");
        assert!(
            transport
                .prepare(&[SessionDoc {
                    doc_id: "note-1".to_string(),
                    state_vector: Vec::new(),
                }])
                .is_err(),
            "a failed connection must surface as an error so the supervisor backs off"
        );
    }

    /// A watched session must receive a peer's live update, and a released one
    /// must not.
    ///
    /// This pins the defect the N86 rework fixes at the transport seam: an
    /// observer with an empty outbox is only reachable because the supervisor
    /// opens (and later closes) a session per watched document. The server here
    /// is a faithful miniature of `/sync`: `Hello → Ack`, and every `Update` is
    /// fanned out verbatim to the other connections of the document.
    #[test]
    fn a_watched_session_receives_peer_updates_and_release_stops_them() {
        use std::sync::mpsc as std_mpsc;
        use std::time::Instant;

        use futures_util::{SinkExt, StreamExt};
        use tokio::sync::mpsc as tokio_mpsc;
        use znotes_core::transport::Scheme;

        type Peers = Arc<Mutex<Vec<(u64, tokio_mpsc::UnboundedSender<Vec<u8>>)>>>;

        let (ready_tx, ready_rx) = std_mpsc::channel::<u16>();
        let peers: Peers = Arc::new(Mutex::new(Vec::new()));
        let stop = Arc::new(AtomicBool::new(false));
        let server_peers = Arc::clone(&peers);
        let server_stop = Arc::clone(&stop);

        let server = std::thread::spawn(move || {
            let runtime = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .expect("server runtime");
            runtime.block_on(async move {
                let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
                    .await
                    .expect("bind");
                let port = listener.local_addr().expect("addr").port();
                ready_tx.send(port).expect("report port");
                while !server_stop.load(Ordering::Relaxed) {
                    let Ok(accepted) =
                        tokio::time::timeout(Duration::from_millis(100), listener.accept()).await
                    else {
                        continue;
                    };
                    let Ok((stream, _)) = accepted else { continue };
                    let Ok(ws) = tokio_tungstenite::accept_async(stream).await else {
                        continue;
                    };
                    let peers = Arc::clone(&server_peers);
                    tokio::spawn(async move {
                        let (mut sink, mut frames) = ws.split();
                        let (tx, mut outgoing) = tokio_mpsc::unbounded_channel::<Vec<u8>>();
                        let me = {
                            let mut guard = peers.lock().expect("peers");
                            let id = guard.len() as u64 + 1;
                            guard.push((id, tx));
                            id
                        };
                        loop {
                            tokio::select! {
                                queued = outgoing.recv() => {
                                    let Some(bytes) = queued else { break };
                                    if sink.send(Message::binary(bytes)).await.is_err() {
                                        break;
                                    }
                                }
                                frame = frames.next() => match frame {
                                    Some(Ok(Message::Binary(data))) => match decode(&data) {
                                        Ok(SyncMessage::Hello(hello)) => {
                                            let Ok(ack) = encode(&SyncMessage::Ack(
                                                znotes_sync::Ack::new(hello.doc_id, Vec::new()),
                                            )) else {
                                                break;
                                            };
                                            if sink.send(Message::binary(ack)).await.is_err() {
                                                break;
                                            }
                                        }
                                        // Fan out the exact bytes the writer sent.
                                        Ok(SyncMessage::Update(_)) => {
                                            let bytes = data.to_vec();
                                            let guard = peers.lock().expect("peers");
                                            for (id, peer) in guard.iter() {
                                                if *id != me {
                                                    let _ = peer.send(bytes.clone());
                                                }
                                            }
                                        }
                                        Ok(SyncMessage::Ping { nonce }) => {
                                            let Ok(pong) = encode(&SyncMessage::Pong { nonce }) else {
                                                break;
                                            };
                                            if sink.send(Message::binary(pong)).await.is_err() {
                                                break;
                                            }
                                        }
                                        Ok(_) | Err(_) => {}
                                    },
                                    Some(Ok(Message::Close(_) | Message::Pong(_) | Message::Ping(_) | Message::Frame(_)))
                                    | Some(Ok(Message::Text(_)))
                                    | None
                                    | Some(Err(_)) => break,
                                },
                            }
                        }
                        peers
                            .lock()
                            .expect("peers")
                            .retain(|(id, _)| *id != me);
                    });
                }
            });
        });

        let port = ready_rx
            .recv_timeout(Duration::from_secs(5))
            .expect("server ready");
        let endpoint = ServerEndpoint {
            scheme: Scheme::Ws,
            host: "127.0.0.1".into(),
            port,
        };
        let mut writer = SocketTransport::new(&endpoint, "token-a").expect("writer transport");
        let mut reader = SocketTransport::new(&endpoint, "token-b").expect("reader transport");
        let session = |doc_id: &str| SessionDoc {
            doc_id: doc_id.to_string(),
            state_vector: Vec::new(),
        };

        writer
            .prepare(&[session("note-1")])
            .expect("writer session");
        reader
            .prepare(&[session("note-1")])
            .expect("reader session");

        writer.send("note-1", b"typed").expect("deliver the edit");
        let deadline = Instant::now() + Duration::from_secs(2);
        let mut seen = false;
        while Instant::now() <= deadline {
            let updates = reader.poll_remote().expect("reader poll");
            if updates
                .iter()
                .any(|update| update.doc_id == "note-1" && update.update.as_slice() == b"typed")
            {
                seen = true;
                break;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        assert!(
            seen,
            "an open note must receive a peer's edit without any local save"
        );

        // Closing the note must end the session, and with it the fan-out.
        reader.release(&[]);
        assert!(
            reader.conns.is_empty(),
            "releasing the watched document closes its socket"
        );
        writer.send("note-1", b"after-close").expect("deliver edit");
        let quiet = Instant::now();
        let mut leaked: Vec<RemoteUpdate> = Vec::new();
        while quiet.elapsed() < Duration::from_millis(500) {
            leaked.extend(reader.poll_remote().expect("reader poll"));
            std::thread::sleep(Duration::from_millis(20));
        }
        assert!(
            leaked.is_empty(),
            "a closed note must not receive further edits: {leaked:?}"
        );

        // Release also leaves unrelated sessions alone.
        let _ = writer.poll_remote();
        assert!(
            !writer.conns.is_empty(),
            "the writer's own session survives"
        );

        drop(reader);
        drop(writer);
        stop.store(true, Ordering::Relaxed);
        let _ = server.join();
    }

    /// Read a note's body straight from the vault's SQLite copy.
    fn note_body(db_path: &Path, note_id: i64) -> String {
        let conn = znotes_core::db::open_db(db_path.to_string_lossy().as_ref())
            .expect("open the index database");
        let note = znotes_core::note::get_note(&conn, note_id).expect("read the note");
        note.blocks
            .iter()
            .map(|block| block.content.as_str())
            .collect()
    }

    /// Real server, two real device clients: an observing device sees the
    /// writer's line within two seconds, and stops receiving once it closes the
    /// note.
    ///
    /// Ignored by default because it needs a running `znotes-server` and two
    /// signed-in device access tokens. It drives the production per-document
    /// transport (`SocketTransport` + `LiveTransport::prepare/release/
    /// poll_remote`) and the production apply path
    /// ([`apply_remote_update`]), i.e. exactly the halves the supervisor wires
    /// together. Run it with:
    ///
    /// ```text
    /// ZNOTES_N86_SERVER_URL=ws://127.0.0.1:18787 \
    /// ZNOTES_N86_TOKEN_A=za1.… ZNOTES_N86_TOKEN_B=za1.… \
    /// cargo test -p znotes-desktop --lib \
    ///   commands::sync::tests::real_server_observer -- --ignored --nocapture
    /// ```
    #[test]
    #[ignore = "needs a running znotes-server plus two device tokens (see the doc comment)"]
    fn real_server_observer_sees_typing_within_two_seconds() {
        use std::time::Instant;

        use znotes_core::transport::Scheme;

        let Ok(server) = std::env::var("ZNOTES_N86_SERVER_URL") else {
            panic!("ZNOTES_N86_SERVER_URL is not set");
        };
        let token_a = std::env::var("ZNOTES_N86_TOKEN_A").expect("ZNOTES_N86_TOKEN_A");
        let token_b = std::env::var("ZNOTES_N86_TOKEN_B").expect("ZNOTES_N86_TOKEN_B");
        let endpoint = parse_server_url(&server).expect("parse the server url");
        assert_eq!(
            endpoint.scheme,
            Scheme::Ws,
            "this build has no TLS stack; point the test at a ws:// origin"
        );

        // A fresh vault with one note: the observer opens it and never saves.
        let dir = TempDirGuard::new(std::env::temp_dir().join(format!(
            "znotes-n86-observer-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|elapsed| elapsed.as_nanos())
                .unwrap_or(0)
        )));
        let db_path = dir.join(".znotes").join("index.db");
        let note_id = {
            let conn = znotes_core::db::open_db(&db_path).expect("open the index database");
            // The document id must have no history on the server. A fresh vault
            // always numbers its first note 1, so a second run against the same
            // server would otherwise inherit the previous run's document and
            // "see" its old lines in the catch-up instead of this run's edit.
            // Seeding the AUTOINCREMENT sequence gives this run a virgin id.
            let unique = i64::try_from(
                SystemTime::now()
                    .duration_since(UNIX_EPOCH)
                    .map(|elapsed| elapsed.as_nanos() % 1_000_000_000)
                    .unwrap_or(0),
            )
            .unwrap_or(0)
                + 1_000;
            conn.execute_batch(&format!(
                "INSERT INTO sqlite_sequence (name, seq) \
                 SELECT 'nodes', {unique} \
                 WHERE NOT EXISTS (SELECT 1 FROM sqlite_sequence WHERE name = 'nodes');\
                 UPDATE sqlite_sequence SET seq = {unique} WHERE name = 'nodes';"
            ))
            .expect("seed the note id sequence");
            znotes_core::note::create_note(&conn, None, "旁观验证", Some("初始内容"))
                .expect("create the note")
                .node
                .id
        };
        let vault = crate::state::VaultPaths {
            vault_path: dir.path().to_path_buf(),
            db_path: db_path.clone(),
            notes_dir: "notes".to_string(),
            capture_dir: "inbox".to_string(),
        };
        let state = AppState::default();
        state.set_vault(vault);
        let doc_id = doc_for_note(note_id);
        let session = || SessionDoc {
            doc_id: doc_id.clone(),
            state_vector: Vec::new(),
        };

        // Two real devices: one socket each, both on the same document.
        let mut writer = SocketTransport::new(&endpoint, &token_a).expect("device A");
        let mut observer = SocketTransport::new(&endpoint, &token_b).expect("device B");
        writer
            .prepare(&[session()])
            .expect("device A subscribes to the document");
        observer
            .prepare(&[session()])
            .expect("device B subscribes to the document");
        // Drain the empty-document catch-up both handshakes queued.
        for update in writer
            .poll_remote()
            .expect("device A catch-up")
            .into_iter()
            .chain(observer.poll_remote().expect("device B catch-up"))
        {
            if update.update.is_empty() {
                continue;
            }
            apply_remote_update(&state, &update.doc_id, &update.update).expect("apply catch-up");
        }
        assert!(
            !note_body(&db_path, note_id).contains("旁观者能看到的第一行"),
            "the document must start empty on {doc_id}"
        );

        // A types. The bytes are exactly what a flush of A's outbox sends.
        let mut replica = DocRegistry::new();
        replica.create_with_client_id(doc_id.clone(), 11);
        let first = replica
            .append_text(&doc_id, "旁观者能看到的第一行\n")
            .expect("encode device A's edit");

        let started = Instant::now();
        writer
            .send(&doc_id, &first)
            .expect("device A delivers its save");
        let mut seen_after = None;
        while started.elapsed() < Duration::from_secs(2) {
            for update in observer.poll_remote().expect("device B poll") {
                if update.update.is_empty() {
                    continue;
                }
                apply_remote_update(&state, &update.doc_id, &update.update)
                    .expect("apply device A's edit on device B");
            }
            if note_body(&db_path, note_id).contains("旁观者能看到的第一行") {
                seen_after = Some(started.elapsed());
                break;
            }
            std::thread::sleep(Duration::from_millis(25));
        }
        let seen_after = seen_after.expect("device B must show the typed line within two seconds");
        println!(
            "[N86] device B (observe only) showed device A's line after {:?}",
            seen_after
        );
        assert!(seen_after < Duration::from_secs(2), "took {seen_after:?}");

        // B closes the note: the subscription must end on the spot.
        observer.release(&[]);
        assert!(
            observer.conns.is_empty(),
            "closing the note releases the /sync session"
        );

        let second = replica
            .append_text(&doc_id, "关闭后新增的行\n")
            .expect("encode device A's second edit");
        let closed_at = Instant::now();
        writer
            .send(&doc_id, &second)
            .expect("device A delivers its save");
        // A is a subscriber too, so it receives its own echo: the server really
        // did fan the second edit out to every live session.
        let mut echoed = false;
        while closed_at.elapsed() < Duration::from_secs(2) && !echoed {
            for update in writer.poll_remote().expect("device A poll") {
                if update.update == second {
                    echoed = true;
                }
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        assert!(echoed, "the server published the second edit");
        let late: Vec<RemoteUpdate> = observer.poll_remote().expect("device B poll");
        assert!(
            late.is_empty(),
            "a closed note must not receive the second edit: {late:?}"
        );
        let body = note_body(&db_path, note_id);
        assert!(body.contains("旁观者能看到的第一行"), "{body}");
        assert!(
            !body.contains("关闭后新增的行"),
            "device B's closed note kept receiving: {body}"
        );

        drop(writer);
        drop(observer);
        let _ = std::fs::remove_dir_all(dir.path());
    }

    /* ------------------------------------------------------------------ */
    /* Whole-vault sync bypasses the legacy single-document pipeline        */
    /* ------------------------------------------------------------------ */

    fn temp_vault_for_bypass(tag: &str) -> (TempDirGuard, crate::state::AppState) {
        let dir = temp_sync_dir(tag);
        let meta = dir.join(".znotes");
        std::fs::create_dir_all(meta.join("sync")).expect("create .znotes/sync");
        let db_path = meta.join("index.db");
        let _ = znotes_core::db::open_db(&db_path).expect("open db");
        // Signed-in account for the vault (server ws://127.0.0.1:8787, user-1).
        let store = znotes_core::auth::AuthStore::at_path(meta.join(znotes_core::auth::AUTH_FILE));
        let now = now_unix();
        store
            .save(&znotes_core::auth::SessionTokens {
                user_id: "user-1".into(),
                device_id: "dev-1".into(),
                access_token: "za1.aaaa.bbbb".into(),
                refresh_token: "zr1.cccc.dddd".into(),
                access_expires_at: now + 3600,
                refresh_expires_at: now + 86_400,
            })
            .expect("save tokens");
        std::fs::write(
            meta.join("account.json"),
            br#"{"version":1,"device_id":"dev-1","server_url":"ws://127.0.0.1:8787","email":"alice@example.com"}"#,
        )
        .expect("write profile");
        let state = crate::state::AppState::default();
        state.set_vault(crate::state::VaultPaths {
            vault_path: dir.path().to_path_buf(),
            db_path,
            notes_dir: "notes".to_string(),
            capture_dir: "inbox".to_string(),
        });
        (dir, state)
    }

    fn mark_whole_vault_initialized(dir: &Path) {
        let record = serde_json::json!({
            "version": 1,
            "server_url": "ws://127.0.0.1:8787",
            "email": "alice@example.com",
            "user_id": "user-1",
            "last_version": 3,
            "fingerprint": "fp-1",
            "initialized_for": "ws://127.0.0.1:8787|user-1",
            "last_synced_at": 1_700_000_000,
            "last_action": "upload",
        });
        std::fs::write(
            dir.join(".znotes").join("sync").join("vault-sync.json"),
            serde_json::to_vec(&record).expect("serialize"),
        )
        .expect("write vault-sync.json");
    }

    #[test]
    fn whole_vault_initialized_is_false_until_the_record_matches_the_account() {
        let (dir, state) = temp_vault_for_bypass("bypass-flag");
        assert!(
            !super::super::vault_sync::vault_sync_initialized(&state),
            "a fresh signed-in vault without a first sync is not initialized"
        );
        mark_whole_vault_initialized(&dir);
        assert!(super::super::vault_sync::vault_sync_initialized(&state));
        // Another server or account does not match.
        std::fs::write(
            dir.join(".znotes").join("sync").join("vault-sync.json"),
            serde_json::to_vec(&serde_json::json!({ "version": 1, "initialized_for": "ws://other:1|user-1" }))
                .expect("serialize"),
        )
        .expect("rewrite record");
        assert!(!super::super::vault_sync::vault_sync_initialized(&state));
        let _ = std::fs::remove_dir_all(dir.path());
    }

    #[test]
    fn enqueue_local_op_is_a_noop_once_whole_vault_sync_is_initialized() {
        let (dir, state) = temp_vault_for_bypass("bypass-enqueue");
        // Before initialization the legacy queue accepts work as usual.
        let _status = enqueue_local_op(&state, "note-2", vec![1, 2, 3]).expect("enqueue before init");
        let outbox_path = dir.join(".znotes").join("sync").join(OUTBOX_FILE);
        assert!(outbox_path.exists(), "legacy outbox written before initialization");
        let before = std::fs::read(&outbox_path).expect("read outbox");
        mark_whole_vault_initialized(&dir);
        // After initialization: no-op, the outbox file is untouched.
        let _ = enqueue_local_op(&state, "note-2", vec![9, 9, 9]).expect("enqueue after init");
        let after = std::fs::read(&outbox_path).expect("read outbox");
        assert_eq!(before, after, "queued ops must not change once whole-vault sync is active");
        let _ = std::fs::remove_dir_all(dir.path());
    }

    #[test]
    fn stop_old_single_doc_sync_clears_outbox_and_note_mirrors_but_keeps_vault_record() {
        let (dir, state) = temp_vault_for_bypass("bypass-stop");
        mark_whole_vault_initialized(&dir);
        let sync_dir = dir.join(".znotes").join("sync");
        let docs_dir = sync_dir.join(DOCS_DIR);
        std::fs::create_dir_all(&docs_dir).expect("create docs dir");
        // Stale legacy state: queued op + CRDT mirrors.
        let mut outbox = SyncOutbox::open(sync_dir.join(OUTBOX_FILE)).expect("open outbox");
        outbox.enqueue("note-2", vec![1, 2, 3], now_unix()).expect("enqueue");
        assert!(!outbox.queue().is_empty());
        std::fs::write(docs_dir.join("note-2.bin"), b"crdt").expect("write mirror");
        std::fs::write(docs_dir.join("other.bin"), b"keep").expect("write unrelated mirror");
        let _ = &state;

        let status = stop_old_single_doc_sync_inner(&dir);
        assert!(status.server_url.is_none());
        assert_eq!(status.phase, SyncPhaseDto::Offline);
        assert!(!sync_dir.join(OUTBOX_FILE).exists(), "queued outbox ops dropped");
        assert!(!docs_dir.join("note-2.bin").exists(), "note CRDT mirror dropped");
        assert!(docs_dir.join("other.bin").exists(), "unrelated files stay");
        assert!(
            sync_dir.join("vault-sync.json").exists(),
            "whole-vault record must survive"
        );
        assert!(dir.join(".znotes").join("account.json").exists());
        let _ = std::fs::remove_dir_all(dir.path());
    }
}
