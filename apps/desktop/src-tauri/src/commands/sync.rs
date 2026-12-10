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

use futures_util::{SinkExt, StreamExt};
use serde::Serialize;
use specta::Type;
use tauri::{AppHandle, Emitter, State};
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::{connect_async, MaybeTlsStream, WebSocketStream};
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
struct RemoteUpdate {
    doc_id: String,
    update: Vec<u8>,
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
    /// Ensure a ready session exists for each of `doc_ids`.
    fn prepare(&mut self, doc_ids: &[String]) -> Result<(), String>;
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
    fn prepare(&mut self, _doc_ids: &[String]) -> Result<(), String> {
        Ok(())
    }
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
    /// The handshake is `Hello(doc, client_id, empty sv)` followed by the
    /// server's `Update(diff)` and `Ack`. Waiting for the `Ack` is what makes a
    /// rejected token / wrong document surface here as an error instead of
    /// after the first flush.
    fn open_doc(&mut self, doc_id: &str) -> Result<(), String> {
        if self.conns.contains_key(doc_id) {
            return Ok(());
        }
        let url = self.doc_url(doc_id);
        let runtime = &self.runtime;
        let upgraded = runtime.block_on(async {
            tokio::time::timeout(CONNECT_TIMEOUT, connect_async(url.as_str())).await
        });
        let mut stream = match upgraded {
            Ok(Ok((stream, _response))) => stream,
            // The error is deliberately not formatted: the URL carries the
            // token and `tungstenite` may echo it.
            Ok(Err(_)) => return Err(format!("无法连接同步服务器（{}）", self.origin)),
            Err(_) => return Err("连接同步服务器超时".to_string()),
        };

        let hello = SyncMessage::hello(doc_id, client_id_for(doc_id), Vec::new());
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
        self.open_doc(doc_id)?;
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

    fn prepare(&mut self, doc_ids: &[String]) -> Result<(), String> {
        for doc_id in doc_ids {
            self.open_doc(doc_id)?;
        }
        Ok(())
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
    }
    rt.db_path = Some(db_path);
    if rt.docs.is_none() {
        rt.docs = Some(DocRegistry::new());
    }
    Ok(())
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
pub fn sync_now(app: AppHandle) -> Result<SyncStatusDto, AppError> {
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
    let now = now_unix();

    let mut rt = lock_runtime();
    ensure_runtime(&mut rt, state)?;
    let outbox = rt.outbox.as_mut().expect("the outbox was initialized above");
    outbox
        .enqueue(doc_id.to_string(), payload, now)
        .map_err(map_store_error)?;
    Ok(status_of(&rt))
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
    doc_ids: Vec<String>,
    retry_due: bool,
}

fn read_step(generation: u64, outbox_path: &Path, now: i64) -> Option<Step> {
    let rt = lock_runtime();
    if rt.generation != generation || rt.outbox_path.as_deref() != Some(outbox_path) {
        return None;
    }
    let outbox = rt.outbox.as_ref()?;
    let mut doc_ids: Vec<String> = outbox
        .queue()
        .ops()
        .iter()
        .map(|op| op.doc_id().to_string())
        .collect();
    doc_ids.sort();
    doc_ids.dedup();
    Some(Step {
        phase: outbox.state().phase(),
        pending: outbox.state().pending_ops() as usize,
        doc_ids,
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
                // Establish the real sessions (or, with no queued docs, at least
                // prove the host is reachable). Only a genuine success yields
                // `Connected`; any failure counts toward the backoff.
                let attempt: Result<(), String> = match live.as_mut() {
                    Some(transport) if !step.doc_ids.is_empty() => transport.prepare(&step.doc_ids),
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
            .prepare(&["note-1".to_string()])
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
            transport.prepare(&["note-1".to_string()]).is_err(),
            "a failed connection must surface as an error so the supervisor backs off"
        );
    }
}
