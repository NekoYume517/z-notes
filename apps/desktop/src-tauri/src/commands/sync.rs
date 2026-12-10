//! Client synchronisation commands: session lifecycle, status and the durable
//! offline queue (N30).
//!
//! The heavy lifting (state machine, ordered replay, restart persistence) lives
//! in [`znotes_core::sync_state`]. This module is the desktop shell around it:
//!
//! * [`sync_connect`] — validate the server URL/token, open the vault's outbox
//!   and start the supervisor;
//! * [`sync_status`] — snapshot for the status widget;
//! * [`sync_now`] — user-initiated retry ("click the status icon");
//! * [`sync_disconnect`] — stop the session without dropping queued edits.
//!
//! # Supervisor
//!
//! A single named worker thread owns connection liveness. It probes the
//! configured host with a plain TCP connect (a cheap reachability check that
//! works for both `ws://` and `wss://`), drives `connecting → idle/syncing`,
//! and schedules exponential backoff on failure. State changes are written to
//! the outbox before the `sync:status` event is emitted, so a UI that reacts to
//! the event always reads the state that was persisted.
//!
//! The HTTP/WebSocket *handshake and CRDT payload encoding* are deliberately
//! not part of this node: they are attached through
//! [`install_transport_factory`]. Until a transport is installed,
//! [`UnavailableTransport`] records an actionable error for non-empty queues
//! instead of pretending the edits were delivered — the queue itself is never
//! dropped. The status UI is fully functional in that state.
//!
//! # Secrets
//!
//! The token is held in memory only. It is never written to the outbox, never
//! included in status snapshots and never logged.

use std::net::{TcpStream, ToSocketAddrs};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::Serialize;
use specta::Type;
use tauri::{AppHandle, Emitter, State};
use znotes_core::sync_state::{
    SyncEvent, SyncOutbox, SyncPhase, SyncState, SyncStoreError, SyncTransport,
};

use super::{AppError, ErrorCode};
use crate::state::AppState;

/// Event name the status widget listens to.
pub const SYNC_STATUS_EVENT: &str = "sync:status";

/// Outbox file name under `<vault>/.znotes/sync/`.
const OUTBOX_FILE: &str = "outbox.toml";

/// How long a reachability probe may take before it counts as a failure.
const PROBE_TIMEOUT: Duration = Duration::from_secs(3);

/// Period of the supervisor tick. Short enough to react to `sync_now`, long
/// enough to be invisible in CPU usage.
const TICK: Duration = Duration::from_millis(400);

/// How often a healthy connection is re-probed.
const HEALTH_INTERVAL_SECS: i64 = 10;

/// Message recorded when the queue has work but no wire transport is
/// installed. Kept actionable: it tells the user the data is safe and where it
/// is waiting.
const TRANSPORT_NOT_WIRED: &str =
    "同步传输层尚未接入此构建；改动已保存在本地队列，接入后将按顺序补传";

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
fn outbox_path_for(state: &AppState) -> Result<PathBuf, AppError> {
    let vault = state.vault().ok_or_else(|| {
        AppError::new(
            ErrorCode::InvalidQuery,
            "no vault is open, so sync cannot be configured",
        )
    })?;
    Ok(vault.vault_path.join(".znotes").join("sync").join(OUTBOX_FILE))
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
/* Transport seam                                                              */
/* -------------------------------------------------------------------------- */

/// Factory for the wire transport used to flush the outbox.
pub type TransportFactory = dyn Fn() -> Box<dyn SyncTransport + Send> + Send + Sync;

fn transport_slot() -> &'static Mutex<Option<Arc<TransportFactory>>> {
    static SLOT: OnceLock<Mutex<Option<Arc<TransportFactory>>>> = OnceLock::new();
    SLOT.get_or_init(|| Mutex::new(None))
}

/// Install the wire transport (WebSocket + CRDT encoding).
///
/// The collaboration milestone registers its transport here. Until then the
/// queue drains through [`UnavailableTransport`], which reports an actionable
/// error instead of silently discarding data.
pub fn install_transport_factory(factory: Arc<TransportFactory>) {
    let mut slot = transport_slot()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    *slot = Some(factory);
}

fn make_transport() -> Box<dyn SyncTransport + Send> {
    let slot = transport_slot()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    match slot.as_ref() {
        Some(factory) => factory(),
        None => Box::new(UnavailableTransport),
    }
}

/// Placeholder transport used until the collaboration layer installs a real
/// one. It never claims a payload was delivered.
struct UnavailableTransport;

impl SyncTransport for UnavailableTransport {
    fn send(&mut self, _doc_id: &str, _payload: &[u8]) -> Result<(), String> {
        Err(TRANSPORT_NOT_WIRED.to_string())
    }
}

/* -------------------------------------------------------------------------- */
/* Commands                                                                    */
/* -------------------------------------------------------------------------- */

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
    parse_server_url(&server_url)?;

    let outbox_path = outbox_path_for(&state)?;
    let now = now_unix();
    let status = {
        let mut rt = lock_runtime();
        if rt.outbox_path.as_deref() != Some(outbox_path.as_path()) {
            stop_worker(&mut rt);
            rt.outbox = Some(SyncOutbox::open(&outbox_path).map_err(map_store_error)?);
            rt.outbox_path = Some(outbox_path);
        }
        rt.server_url = Some(server_url.clone());
        rt.token = Some(token);

        let outbox = rt
            .outbox
            .as_mut()
            .expect("the outbox was initialized above");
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
///
/// This is what clicking the status widget calls. The command returns the
/// state as it is *now*; the supervisor emits the follow-up snapshots.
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
    let outbox_path = outbox_path_for(state)?;
    let now = now_unix();

    let mut rt = lock_runtime();
    if rt.outbox_path.as_deref() != Some(outbox_path.as_path()) {
        rt.outbox = Some(SyncOutbox::open(&outbox_path).map_err(map_store_error)?);
        rt.outbox_path = Some(outbox_path);
    }
    let outbox = rt.outbox.as_mut().expect("the outbox was initialized above");
    outbox
        .enqueue(doc_id.to_string(), payload, now)
        .map_err(map_store_error)?;
    Ok(status_of(&rt))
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
    let path = rt
        .outbox_path
        .clone()
        .ok_or_else(|| AppError::new(ErrorCode::Internal, "sync outbox path is not configured"))?;
    let server_url = rt
        .server_url
        .clone()
        .ok_or_else(|| AppError::new(ErrorCode::InvalidQuery, "sync server URL is not configured"))?;
    let endpoint = parse_server_url(&server_url)?;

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
        .spawn(move || supervisor_loop(app, generation, stop, path, endpoint));
    Ok(())
}

fn supervisor_loop(
    app: AppHandle,
    generation: u64,
    stop: Arc<AtomicBool>,
    outbox_path: PathBuf,
    endpoint: ServerEndpoint,
) {
    let mut next_health = 0_i64;

    loop {
        if stop.load(Ordering::Relaxed) {
            return;
        }
        std::thread::sleep(TICK);
        if stop.load(Ordering::Relaxed) {
            return;
        }

        let now = now_unix();
        let (phase, pending) = {
            let rt = lock_runtime();
            if rt.generation != generation || rt.outbox_path.as_deref() != Some(outbox_path.as_path())
            {
                return;
            }
            match rt.outbox.as_ref() {
                Some(outbox) => (outbox.state().phase(), outbox.state().pending_ops()),
                None => return,
            }
        };

        match phase {
            SyncPhase::Connecting => match probe_server(&endpoint) {
                Ok(()) => {
                    if !update(generation, &outbox_path, |outbox| {
                        outbox.mark_connected(now)
                    }) {
                        return;
                    }
                    next_health = now + HEALTH_INTERVAL_SECS;
                    emit_current(&app);
                }
                Err(message) => {
                    if !update(generation, &outbox_path, |outbox| {
                        outbox.connection_lost(Some(message), now)
                    }) {
                        return;
                    }
                    emit_current(&app);
                }
            },
            SyncPhase::Syncing => {
                if pending > 0 {
                    flush_pending(generation, &outbox_path, now);
                    next_health = now + HEALTH_INTERVAL_SECS;
                    emit_current(&app);
                } else if now >= next_health {
                    next_health = now + HEALTH_INTERVAL_SECS;
                    if let Err(message) = probe_server(&endpoint) {
                        if !update(generation, &outbox_path, |outbox| {
                            outbox.connection_lost(Some(message), now)
                        }) {
                            return;
                        }
                        emit_current(&app);
                    }
                }
            }
            SyncPhase::Idle => {
                if now >= next_health {
                    next_health = now + HEALTH_INTERVAL_SECS;
                    if let Err(message) = probe_server(&endpoint) {
                        if !update(generation, &outbox_path, |outbox| {
                            outbox.connection_lost(Some(message), now)
                        }) {
                            return;
                        }
                        emit_current(&app);
                    }
                }
            }
            SyncPhase::Offline | SyncPhase::Error => {
                let due = {
                    let rt = lock_runtime();
                    if rt.generation != generation
                        || rt.outbox_path.as_deref() != Some(outbox_path.as_path())
                    {
                        return;
                    }
                    rt.outbox
                        .as_ref()
                        .is_some_and(|outbox| outbox.state().retry_due(now))
                };
                if due {
                    let event = if phase == SyncPhase::Error {
                        SyncEvent::Retry
                    } else {
                        SyncEvent::Connect
                    };
                    if !update(generation, &outbox_path, |outbox| outbox.apply(event, now)) {
                        return;
                    }
                    emit_current(&app);
                }
            }
        }
    }
}

fn update<F>(generation: u64, outbox_path: &Path, apply: F) -> bool
where
    F: FnOnce(&mut SyncOutbox) -> Result<znotes_core::sync_state::Transition, SyncStoreError>,
{
    let mut rt = lock_runtime();
    if rt.generation != generation || rt.outbox_path.as_deref() != Some(outbox_path) {
        return false;
    }
    let Some(outbox) = rt.outbox.as_mut() else {
        return false;
    };
    apply(outbox).is_ok()
}

fn flush_pending(generation: u64, outbox_path: &Path, now: i64) {
    let mut rt = lock_runtime();
    if rt.generation != generation || rt.outbox_path.as_deref() != Some(outbox_path) {
        return;
    }
    let Some(outbox) = rt.outbox.as_mut() else {
        return;
    };
    let mut transport = make_transport();
    let _ = outbox.flush(transport.as_mut(), now);
}

/* -------------------------------------------------------------------------- */
/* Reachability                                                                */
/* -------------------------------------------------------------------------- */

#[derive(Debug, Clone)]
struct ServerEndpoint {
    host: String,
    port: u16,
}

fn parse_server_url(raw: &str) -> Result<ServerEndpoint, AppError> {
    let (rest, default_port) = match raw.strip_prefix("ws://") {
        Some(rest) => (rest, 80_u16),
        None => match raw.strip_prefix("wss://") {
            Some(rest) => (rest, 443_u16),
            None => {
                return Err(AppError::new(
                    ErrorCode::InvalidQuery,
                    "sync server URL must start with ws:// or wss://",
                ))
            }
        },
    };

    let authority = rest
        .split(['/', '?', '#'])
        .next()
        .unwrap_or_default()
        .trim();
    if authority.is_empty() {
        return Err(AppError::new(
            ErrorCode::InvalidQuery,
            "sync server URL is missing a host",
        ));
    }

    let (host, port) = match authority.rsplit_once(':') {
        Some((host, port)) if !host.contains(':') && !port.is_empty() => {
            let port = port.parse::<u16>().map_err(|_| {
                AppError::new(ErrorCode::InvalidQuery, "sync server port is not a number")
            })?;
            (host, port)
        }
        _ => (authority, default_port),
    };
    if host.is_empty() {
        return Err(AppError::new(
            ErrorCode::InvalidQuery,
            "sync server URL is missing a host",
        ));
    }

    Ok(ServerEndpoint {
        host: host.to_string(),
        port,
    })
}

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
    fn parses_ws_and_wss_urls_with_default_ports() {
        let ws = parse_server_url("ws://localhost:8080/sync?doc=x").unwrap();
        assert_eq!(ws.host, "localhost");
        assert_eq!(ws.port, 8080);

        let wss = parse_server_url("wss://sync.example.com").unwrap();
        assert_eq!(wss.host, "sync.example.com");
        assert_eq!(wss.port, 443);

        let bare = parse_server_url("ws://127.0.0.1/").unwrap();
        assert_eq!(bare.host, "127.0.0.1");
        assert_eq!(bare.port, 80);
    }

    #[test]
    fn rejects_other_schemes_and_missing_hosts() {
        assert!(parse_server_url("http://example.com").is_err());
        assert!(parse_server_url("ws://").is_err());
        assert!(parse_server_url("ws://host:not-a-port").is_err());
    }

    #[test]
    fn unavailable_transport_never_reports_success() {
        let mut transport = UnavailableTransport;
        assert!(transport.send("doc", b"payload").is_err());
    }

    #[test]
    fn status_never_carries_the_token() {
        let state = SyncState::new();
        let status = SyncStatusDto::from_state(&state, Some("ws://localhost:8080".into()));
        assert_eq!(status.server_url.as_deref(), Some("ws://localhost:8080"));
        assert_eq!(status.phase, SyncPhaseDto::Offline);
        assert_eq!(status.pending_ops, 0);
    }
}
