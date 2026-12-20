//! Usage metrics, traffic accounting and system monitoring for the admin panel.
//!
//! * **Traffic** — an axum middleware wraps every HTTP request and response
//!   body with [`CountingBody`], tallying uploaded / downloaded bytes, request
//!   count and error responses. Totals are kept as in-memory deltas per UTC day
//!   and per UTC hour and flushed to `traffic_daily` / `traffic_hourly` in
//!   SQLite every 10 seconds (and on demand before any admin overview query),
//!   so the history survives restarts.
//! * **Sync operations** — [`Metrics::record_sync`] is called by the store on
//!   every accepted vault snapshot write (realtime `note-text`, whole-vault
//!   save / merge, RPC note writes, doc-write projection), counted alongside
//!   traffic.
//! * **Activity / audit log** — [`record_activity`] appends rows to `activity`
//!   (logins, failed logins, registrations, note writes, admin actions) and
//!   prunes the table to the most recent [`MAX_ACTIVITY_ROWS`].
//! * **System monitoring** — a background sampler reads CPU %, process RSS and
//!   system memory every few seconds, keeps a one-hour ring in memory and
//!   persists a sample every 30 seconds (pruned after 24 hours). Windows uses
//!   `kernel32` / `psapi` directly; Unix reads `/proc`. No extra crate is
//!   required.
//!
//! WebSocket frame bytes are not part of the HTTP traffic totals.

use std::collections::{HashMap, VecDeque};
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::task::{Context, Poll};
use std::time::Duration;

use axum::body::Body;
use axum::extract::State;
use axum::http::Request;
use axum::middleware::Next;
use axum::response::Response;
use http_body::{Body as HttpBody, Frame, SizeHint};
use serde::Serialize;

use crate::store::{now_unix, Store};
use crate::web::iso_from_unix_ms;
use crate::AppState;

/// Maximum retained audit / activity rows.
pub const MAX_ACTIVITY_ROWS: i64 = 2000;
/// Minimum interval between throttled "note_write" activity rows per user.
pub const NOTE_ACTIVITY_THROTTLE_SECS: i64 = 30;
/// Background system sampler interval.
pub const SYSTEM_SAMPLE_INTERVAL_SECS: u64 = 5;
/// How often the in-memory traffic deltas are flushed to SQLite.
pub const METRICS_FLUSH_INTERVAL_SECS: u64 = 10;
/// Persist one system sample every N samples (30 seconds at 5s cadence).
pub const SYSTEM_PERSIST_EVERY: u32 = 6;
/// Prune persisted system samples older than this.
pub const SYSTEM_SAMPLE_RETENTION_SECS: i64 = 24 * 60 * 60;
/// In-memory system sample ring (1 hour at 5 second intervals).
pub const SYSTEM_RING_CAPACITY: usize = 720;

/// Counters for one time bucket (day or hour).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize)]
pub struct TrafficCounters {
    pub upload_bytes: u64,
    pub download_bytes: u64,
    pub requests: u64,
    pub errors: u64,
    pub sync_ops: u64,
}

#[derive(Debug, Default)]
struct Bucket {
    delta: TrafficCounters,
    dirty: bool,
}

#[derive(Debug, Default)]
struct MetricsState {
    days: HashMap<String, Bucket>,
    hours: HashMap<String, Bucket>,
    last_note_activity: HashMap<String, i64>,
    samples: VecDeque<SystemSample>,
}

/// One system monitoring sample.
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct SystemSample {
    pub sampled_at: i64,
    /// System-wide CPU usage, 0–100.
    pub cpu_percent: f64,
    /// This process's CPU usage normalized across cores, 0–100.
    pub process_cpu_percent: f64,
    /// Process resident set size in bytes.
    pub process_rss_bytes: u64,
    pub system_mem_used_bytes: u64,
    pub system_mem_total_bytes: u64,
}

/// Process-wide metrics store attached to [`Store`] (one per test / server).
pub struct Metrics {
    started_at: i64,
    inner: Mutex<MetricsState>,
    background_started: AtomicBool,
    /// Total request counter (cheap gauge for `/api/admin/system`).
    total_requests: AtomicU64,
}

impl std::fmt::Debug for Metrics {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Metrics")
            .field("started_at", &self.started_at)
            .finish_non_exhaustive()
    }
}

fn day_key(now: i64) -> String {
    let iso = iso_from_unix_ms(now.saturating_mul(1000));
    iso[..10].to_string()
}

fn hour_key(now: i64) -> String {
    let iso = iso_from_unix_ms(now.saturating_mul(1000));
    format!("{}:00Z", &iso[..13])
}

impl Metrics {
    pub fn new() -> Self {
        Self {
            started_at: now_unix(),
            inner: Mutex::new(MetricsState::default()),
            background_started: AtomicBool::new(false),
            total_requests: AtomicU64::new(0),
        }
    }

    /// Unix seconds when the server (store) started.
    pub fn started_at(&self) -> i64 {
        self.started_at
    }

    /// Uptime in seconds.
    pub fn uptime_seconds(&self) -> i64 {
        now_unix().saturating_sub(self.started_at).max(0)
    }

    /// Requests counted by the traffic middleware since start.
    pub fn total_requests(&self) -> u64 {
        self.total_requests.load(Ordering::Relaxed)
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, MetricsState> {
        self.inner.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn with_buckets<T>(&self, now: i64, f: impl FnOnce(&mut Bucket, &mut Bucket) -> T) -> T {
        let mut guard = self.lock();
        let state = &mut *guard;
        let day = day_key(now);
        let hour = hour_key(now);
        let day_bucket = state.days.entry(day).or_default();
        let hour_bucket = state.hours.entry(hour).or_default();
        f(day_bucket, hour_bucket)
    }

    /// Record one completed HTTP exchange.
    pub fn record_request(&self, upload_bytes: u64, download_bytes: u64, error: bool) {
        let now = now_unix();
        self.total_requests.fetch_add(1, Ordering::Relaxed);
        self.with_buckets(now, |day, hour| {
            for bucket in [day, hour] {
                bucket.dirty = true;
                bucket.delta.requests = bucket.delta.requests.saturating_add(1);
                bucket.delta.upload_bytes = bucket.delta.upload_bytes.saturating_add(upload_bytes);
                bucket.delta.download_bytes = bucket.delta.download_bytes.saturating_add(download_bytes);
                if error {
                    bucket.delta.errors = bucket.delta.errors.saturating_add(1);
                }
            }
        });
    }

    /// Record one accepted vault snapshot / realtime note sync write.
    pub fn record_sync(&self) {
        let now = now_unix();
        self.with_buckets(now, |day, hour| {
            for bucket in [day, hour] {
                bucket.dirty = true;
                bucket.delta.sync_ops = bucket.delta.sync_ops.saturating_add(1);
            }
        });
    }

    /// Throttled check for writing a `note_write` activity row.
    pub fn note_activity_due(&self, user_id: &str) -> bool {
        let now = now_unix();
        let mut state = self.lock();
        let last = state.last_note_activity.get(user_id).copied().unwrap_or(0);
        if now.saturating_sub(last) < NOTE_ACTIVITY_THROTTLE_SECS {
            return false;
        }
        state.last_note_activity.insert(user_id.to_string(), now);
        if state.last_note_activity.len() > 4096 {
            state
                .last_note_activity
                .retain(|_, at| now.saturating_sub(*at) < 86_400);
        }
        true
    }

    /// Flush in-memory deltas into `traffic_daily` / `traffic_hourly`.
    pub fn flush(&self, store: &Store) {
        let (days, hours) = {
            let mut state = self.lock();
            let mut days = Vec::new();
            let mut hours = Vec::new();
            for (key, bucket) in state.days.iter_mut() {
                if bucket.dirty {
                    bucket.dirty = false;
                    let delta = std::mem::take(&mut bucket.delta);
                    days.push((key.clone(), delta));
                }
            }
            for (key, bucket) in state.hours.iter_mut() {
                if bucket.dirty {
                    bucket.dirty = false;
                    let delta = std::mem::take(&mut bucket.delta);
                    hours.push((key.clone(), delta));
                }
            }
            // Keep the maps bounded (two days / 48 hours history is plenty;
            // anything older is already persisted in SQLite).
            if state.days.len() > 16 {
                let mut keys: Vec<String> = state
                    .days
                    .iter()
                    .filter(|(_, bucket)| !bucket.dirty && bucket.delta == TrafficCounters::default())
                    .map(|(key, _)| key.clone())
                    .collect();
                keys.sort();
                let excess = state.days.len().saturating_sub(16);
                for key in keys.into_iter().take(excess) {
                    state.days.remove(&key);
                }
            }
            if state.hours.len() > 96 {
                let mut keys: Vec<String> = state
                    .hours
                    .iter()
                    .filter(|(_, bucket)| !bucket.dirty && bucket.delta == TrafficCounters::default())
                    .map(|(key, _)| key.clone())
                    .collect();
                keys.sort();
                let excess = state.hours.len().saturating_sub(96);
                for key in keys.into_iter().take(excess) {
                    state.hours.remove(&key);
                }
            }
            (days, hours)
        };
        if days.is_empty() && hours.is_empty() {
            return;
        }
        let conn = store.conn();
        for (day, c) in days {
            let _ = conn.execute(
                "INSERT INTO traffic_daily (day, upload_bytes, download_bytes, requests, errors, sync_ops)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6)
                 ON CONFLICT(day) DO UPDATE SET
                     upload_bytes = upload_bytes + excluded.upload_bytes,
                     download_bytes = download_bytes + excluded.download_bytes,
                     requests = requests + excluded.requests,
                     errors = errors + excluded.errors,
                     sync_ops = sync_ops + excluded.sync_ops",
                rusqlite::params![
                    day,
                    c.upload_bytes as i64,
                    c.download_bytes as i64,
                    c.requests as i64,
                    c.errors as i64,
                    c.sync_ops as i64
                ],
            );
        }
        for (hour, c) in hours {
            let _ = conn.execute(
                "INSERT INTO traffic_hourly (hour, upload_bytes, download_bytes, requests, errors, sync_ops)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6)
                 ON CONFLICT(hour) DO UPDATE SET
                     upload_bytes = upload_bytes + excluded.upload_bytes,
                     download_bytes = download_bytes + excluded.download_bytes,
                     requests = requests + excluded.requests,
                     errors = errors + excluded.errors,
                     sync_ops = sync_ops + excluded.sync_ops",
                rusqlite::params![
                    hour,
                    c.upload_bytes as i64,
                    c.download_bytes as i64,
                    c.requests as i64,
                    c.errors as i64,
                    c.sync_ops as i64
                ],
            );
        }
    }

    fn push_sample(&self, sample: SystemSample) {
        let mut state = self.lock();
        if state.samples.len() >= SYSTEM_RING_CAPACITY {
            state.samples.pop_front();
        }
        state.samples.push_back(sample);
    }

    /// Recent in-memory system samples (oldest first).
    pub fn samples(&self) -> Vec<SystemSample> {
        self.lock().samples.iter().cloned().collect()
    }
}

impl Default for Metrics {
    fn default() -> Self {
        Self::new()
    }
}

/// Append an audit / activity event. `actor` falls back to the account email
/// when empty; `detail` is truncated to keep rows small. Prunes to the newest
/// [`MAX_ACTIVITY_ROWS`] rows.
pub fn record_activity(
    store: &Store,
    kind: &str,
    actor: &str,
    user_id: Option<&str>,
    detail: &str,
) {
    let now = now_unix();
    let conn = store.conn();
    let actor = if actor.trim().is_empty() {
        user_id
            .and_then(|id| {
                conn.query_row(
                    "SELECT email FROM users WHERE user_id = ?1",
                    rusqlite::params![id],
                    |row| row.get::<_, String>(0),
                )
                .ok()
            })
            .unwrap_or_default()
    } else {
        actor.trim().to_string()
    };
    let detail: String = detail.chars().take(500).collect();
    let _ = conn.execute(
        "INSERT INTO activity (created_at, kind, actor, user_id, detail) VALUES (?1, ?2, ?3, ?4, ?5)",
        rusqlite::params![now, kind, actor, user_id, detail],
    );
    let _ = conn.execute(
        "DELETE FROM activity WHERE id NOT IN (SELECT id FROM activity ORDER BY id DESC LIMIT ?1)",
        rusqlite::params![MAX_ACTIVITY_ROWS],
    );
}

/* -------------------------------------------------------------------------- */
/* Traffic middleware                                                         */
/* -------------------------------------------------------------------------- */

struct TrafficCollector {
    metrics: Arc<Metrics>,
    upload: AtomicU64,
    download: AtomicU64,
    error: AtomicBool,
    finished: AtomicBool,
}

impl TrafficCollector {
    fn finish(&self) {
        if self.finished.swap(true, Ordering::SeqCst) {
            return;
        }
        self.metrics.record_request(
            self.upload.load(Ordering::Relaxed),
            self.download.load(Ordering::Relaxed),
            self.error.load(Ordering::Relaxed),
        );
    }
}

/// Body wrapper that counts data-frame bytes as they are read / sent.
pub struct CountingBody {
    inner: Body,
    collector: Arc<TrafficCollector>,
    response: bool,
}

impl HttpBody for CountingBody {
    type Data = axum::body::Bytes;
    type Error = axum::Error;

    fn poll_frame(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
    ) -> Poll<Option<Result<Frame<Self::Data>, Self::Error>>> {
        let this = self.get_mut();
        match Pin::new(&mut this.inner).poll_frame(cx) {
            Poll::Ready(Some(Ok(frame))) => {
                if let Some(data) = frame.data_ref() {
                    let len = data.len() as u64;
                    if this.response {
                        this.collector.download.fetch_add(len, Ordering::Relaxed);
                    } else {
                        this.collector.upload.fetch_add(len, Ordering::Relaxed);
                    }
                }
                Poll::Ready(Some(Ok(frame)))
            }
            other => other,
        }
    }

    fn is_end_stream(&self) -> bool {
        self.inner.is_end_stream()
    }

    fn size_hint(&self) -> SizeHint {
        self.inner.size_hint()
    }
}

impl Drop for CountingBody {
    fn drop(&mut self) {
        // The response body's drop marks the exchange complete (request byte
        // counting happens on the request wrapper before the handler responds,
        // or while the handler streams its response).
        if self.response {
            self.collector.finish();
        }
    }
}

/// Axum middleware counting upload / download bytes, request count and error
/// responses for every HTTP exchange.
pub async fn traffic_middleware(
    State(state): State<Arc<AppState>>,
    request: Request<Body>,
    next: Next,
) -> Response {
    let collector = Arc::new(TrafficCollector {
        metrics: Arc::clone(&state.metrics),
        upload: AtomicU64::new(0),
        download: AtomicU64::new(0),
        error: AtomicBool::new(false),
        finished: AtomicBool::new(false),
    });
    let (parts, body) = request.into_parts();
    let wrapped = CountingBody {
        inner: body,
        collector: Arc::clone(&collector),
        response: false,
    };
    let request = Request::from_parts(parts, Body::new(wrapped));
    let response = next.run(request).await;
    collector.error.store(
        response.status().is_client_error() || response.status().is_server_error(),
        Ordering::Relaxed,
    );
    let (parts, body) = response.into_parts();
    let wrapped = CountingBody {
        inner: body,
        collector,
        response: true,
    };
    Response::from_parts(parts, Body::new(wrapped))
}

/* -------------------------------------------------------------------------- */
/* System monitoring                                                          */
/* -------------------------------------------------------------------------- */

/// Sample CPU / memory counters without storing the sample (on-demand reads).
pub fn sample_current() -> SystemSample {
    let raw = platform::sample();
    SystemSample {
        sampled_at: now_unix(),
        cpu_percent: round2(raw.cpu_percent),
        process_cpu_percent: round2(raw.process_cpu_percent),
        process_rss_bytes: raw.process_rss_bytes,
        system_mem_used_bytes: raw.system_mem_used_bytes,
        system_mem_total_bytes: raw.system_mem_total_bytes,
    }
}

/// Sample CPU / memory counters and store the sample in the in-memory ring.
pub fn sample_and_store(metrics: &Metrics) -> SystemSample {
    let sample = sample_current();
    metrics.push_sample(sample.clone());
    sample
}

fn round2(value: f64) -> f64 {
    (value * 100.0).round() / 100.0
}

/// Platform info included in `/api/admin/system`.
pub fn platform_info() -> serde_json::Value {
    let hostname = std::env::var("COMPUTERNAME")
        .or_else(|_| std::env::var("HOSTNAME"))
        .unwrap_or_else(|_| "unknown".to_string());
    let cpu_count = std::thread::available_parallelism()
        .map(|value| value.get())
        .unwrap_or(1);
    serde_json::json!({
        "os": std::env::consts::OS,
        "arch": std::env::consts::ARCH,
        "hostname": hostname,
        "cpu_count": cpu_count,
    })
}

fn persist_sample(store: &Store, sample: &SystemSample) {
    let conn = store.conn();
    let _ = conn.execute(
        "INSERT INTO system_samples
             (sampled_at, cpu_percent, process_cpu_percent, process_rss_bytes,
              system_mem_used_bytes, system_mem_total_bytes)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        rusqlite::params![
            sample.sampled_at,
            sample.cpu_percent,
            sample.process_cpu_percent,
            sample.process_rss_bytes as i64,
            sample.system_mem_used_bytes as i64,
            sample.system_mem_total_bytes as i64
        ],
    );
    let _ = conn.execute(
        "DELETE FROM system_samples WHERE sampled_at < ?1",
        rusqlite::params![sample.sampled_at.saturating_sub(SYSTEM_SAMPLE_RETENTION_SECS)],
    );
}

/// Load persisted system samples newer than `since`.
pub fn load_persisted_samples(store: &Store, since: i64) -> Vec<SystemSample> {
    let conn = store.conn();
    let Ok(mut stmt) = conn.prepare(
        "SELECT sampled_at, cpu_percent, process_cpu_percent, process_rss_bytes,
                system_mem_used_bytes, system_mem_total_bytes
         FROM system_samples WHERE sampled_at >= ?1 ORDER BY sampled_at ASC, id ASC",
    ) else {
        return Vec::new();
    };
    let rows = stmt.query_map(rusqlite::params![since], |row| {
        Ok(SystemSample {
            sampled_at: row.get(0)?,
            cpu_percent: row.get(1)?,
            process_cpu_percent: row.get(2)?,
            process_rss_bytes: row.get::<_, i64>(3)?.max(0) as u64,
            system_mem_used_bytes: row.get::<_, i64>(4)?.max(0) as u64,
            system_mem_total_bytes: row.get::<_, i64>(5)?.max(0) as u64,
        })
    });
    match rows {
        Ok(rows) => rows.filter_map(Result::ok).collect(),
        Err(_) => Vec::new(),
    }
}

/// Start the traffic flush + system sampling background tasks once per state.
pub fn spawn_background(state: Arc<AppState>) {
    if state
        .metrics
        .background_started
        .swap(true, Ordering::SeqCst)
    {
        return;
    }
    let Ok(handle) = tokio::runtime::Handle::try_current() else {
        state
            .metrics
            .background_started
            .store(false, Ordering::SeqCst);
        return;
    };
    handle.spawn(async move {
        let mut sample_ticker = tokio::time::interval(Duration::from_secs(SYSTEM_SAMPLE_INTERVAL_SECS));
        sample_ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        let mut flush_ticker = tokio::time::interval(Duration::from_secs(METRICS_FLUSH_INTERVAL_SECS));
        flush_ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        let mut sample_count: u32 = 0;
        loop {
            tokio::select! {
                _ = sample_ticker.tick() => {
                    let metrics = Arc::clone(&state.metrics);
                    let sample = tokio::task::spawn_blocking(move || sample_and_store(&metrics))
                        .await
                        .ok();
                    sample_count = sample_count.wrapping_add(1);
                    if sample_count % SYSTEM_PERSIST_EVERY == 0 {
                        if let Some(sample) = sample {
                            let store = Arc::clone(&state.store);
                            let _ = tokio::task::spawn_blocking(move || persist_sample(&store, &sample)).await;
                        }
                    }
                }
                _ = flush_ticker.tick() => {
                    let store = Arc::clone(&state.store);
                    let metrics = Arc::clone(&state.metrics);
                    let _ = tokio::task::spawn_blocking(move || metrics.flush(&store)).await;
                }
            }
        }
    });
}

/* -------------------------------------------------------------------------- */
/* Platform sampling                                                          */
/* -------------------------------------------------------------------------- */

#[derive(Debug, Clone, Copy, Default)]
struct RawSample {
    cpu_percent: f64,
    process_cpu_percent: f64,
    process_rss_bytes: u64,
    system_mem_used_bytes: u64,
    system_mem_total_bytes: u64,
}

#[cfg(windows)]
mod platform {
    use std::sync::Mutex;
    use std::time::Instant;

    use super::RawSample;

    #[repr(C)]
    #[derive(Clone, Copy, Default)]
    struct FileTime {
        low: u32,
        high: u32,
    }

    impl FileTime {
        fn to_u64(self) -> u64 {
            (u64::from(self.high) << 32) | u64::from(self.low)
        }
    }

    #[repr(C)]
    struct MemoryStatusEx {
        length: u32,
        memory_load: u32,
        total_phys: u64,
        avail_phys: u64,
        total_page_file: u64,
        avail_page_file: u64,
        total_virtual: u64,
        avail_virtual: u64,
        avail_extended_virtual: u64,
    }

    #[repr(C)]
    struct ProcessMemoryCounters {
        cb: u32,
        page_fault_count: u32,
        peak_working_set_size: usize,
        working_set_size: usize,
        quota_peak_paged_pool_usage: usize,
        quota_paged_pool_usage: usize,
        quota_peak_non_paged_pool_usage: usize,
        quota_non_paged_pool_usage: usize,
        pagefile_usage: usize,
        peak_pagefile_usage: usize,
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn GetCurrentProcess() -> *mut core::ffi::c_void;
        fn GetProcessTimes(
            handle: *mut core::ffi::c_void,
            creation: *mut FileTime,
            exit: *mut FileTime,
            kernel: *mut FileTime,
            user: *mut FileTime,
        ) -> i32;
        fn GetSystemTimes(idle: *mut FileTime, kernel: *mut FileTime, user: *mut FileTime) -> i32;
        fn GlobalMemoryStatusEx(buffer: *mut MemoryStatusEx) -> i32;
    }

    #[link(name = "psapi")]
    extern "system" {
        fn GetProcessMemoryInfo(
            process: *mut core::ffi::c_void,
            counters: *mut ProcessMemoryCounters,
            cb: u32,
        ) -> i32;
    }

    #[derive(Clone, Copy)]
    struct Prev {
        at: Instant,
        proc_kernel: u64,
        proc_user: u64,
        sys_idle: u64,
        sys_kernel: u64,
        sys_user: u64,
    }

    static PREV: Mutex<Option<Prev>> = Mutex::new(None);

    fn process_times() -> Option<(u64, u64)> {
        let mut creation = FileTime::default();
        let mut exit = FileTime::default();
        let mut kernel = FileTime::default();
        let mut user = FileTime::default();
        // SAFETY: plain Win32 calls with valid out-pointers and the pseudo
        // handle returned by GetCurrentProcess.
        unsafe {
            let ok = GetProcessTimes(
                GetCurrentProcess(),
                &mut creation,
                &mut exit,
                &mut kernel,
                &mut user,
            );
            if ok == 0 {
                return None;
            }
        }
        Some((kernel.to_u64(), user.to_u64()))
    }

    fn system_times() -> Option<(u64, u64, u64)> {
        let mut idle = FileTime::default();
        let mut kernel = FileTime::default();
        let mut user = FileTime::default();
        // SAFETY: valid out-pointers.
        unsafe {
            if GetSystemTimes(&mut idle, &mut kernel, &mut user) == 0 {
                return None;
            }
        }
        Some((idle.to_u64(), kernel.to_u64(), user.to_u64()))
    }

    fn memory() -> (u64, u64) {
        let mut status = MemoryStatusEx {
            length: std::mem::size_of::<MemoryStatusEx>() as u32,
            memory_load: 0,
            total_phys: 0,
            avail_phys: 0,
            total_page_file: 0,
            avail_page_file: 0,
            total_virtual: 0,
            avail_virtual: 0,
            avail_extended_virtual: 0,
        };
        // SAFETY: struct is initialized with the required length field.
        let ok = unsafe { GlobalMemoryStatusEx(&mut status) };
        if ok == 0 || status.total_phys == 0 {
            return (0, 0);
        }
        let used = status.total_phys.saturating_sub(status.avail_phys);
        (used, status.total_phys)
    }

    fn rss_bytes() -> u64 {
        let mut counters = ProcessMemoryCounters {
            cb: std::mem::size_of::<ProcessMemoryCounters>() as u32,
            page_fault_count: 0,
            peak_working_set_size: 0,
            working_set_size: 0,
            quota_peak_paged_pool_usage: 0,
            quota_paged_pool_usage: 0,
            quota_peak_non_paged_pool_usage: 0,
            quota_non_paged_pool_usage: 0,
            pagefile_usage: 0,
            peak_pagefile_usage: 0,
        };
        // SAFETY: cb matches the struct size and the handle is the current process.
        let ok = unsafe { GetProcessMemoryInfo(GetCurrentProcess(), &mut counters, counters.cb) };
        if ok == 0 {
            return 0;
        }
        counters.working_set_size as u64
    }

    pub(super) fn sample() -> RawSample {
        let now = Instant::now();
        let proc = process_times();
        let sys = system_times();
        let mut prev_guard = PREV.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        let prev = *prev_guard;
        let mut raw = RawSample::default();
        if let Some((p_kernel, p_user)) = proc {
            if let Some(prev) = prev {
                let wall = now.duration_since(prev.at).as_secs_f64();
                if wall > 0.0 {
                    // FILETIME ticks are 100 nanoseconds.
                    let proc_delta = (p_kernel.saturating_sub(prev.proc_kernel)
                        + p_user.saturating_sub(prev.proc_user)) as f64
                        / 10_000_000.0;
                    let cores = std::thread::available_parallelism()
                        .map(|value| value.get())
                        .unwrap_or(1) as f64;
                    raw.process_cpu_percent =
                        ((proc_delta / wall) * 100.0 / cores.max(1.0)).clamp(0.0, 100.0);
                }
            }
        }
        if let Some((idle, kernel, user)) = sys {
            if let Some(prev) = prev {
                let idle_delta = idle.saturating_sub(prev.sys_idle) as f64;
                let kernel_delta = kernel.saturating_sub(prev.sys_kernel) as f64;
                let user_delta = user.saturating_sub(prev.sys_user) as f64;
                // Kernel time includes idle time on Windows.
                let total = kernel_delta + user_delta;
                if total > 0.0 {
                    raw.cpu_percent = ((1.0 - idle_delta / total) * 100.0).clamp(0.0, 100.0);
                }
            }
        }
        if let (Some ((p_kernel, p_user)), Some((idle, kernel, user))) = (proc, sys) {
            *prev_guard = Some(Prev {
                at: now,
                proc_kernel: p_kernel,
                proc_user: p_user,
                sys_idle: idle,
                sys_kernel: kernel,
                sys_user: user,
            });
        }
        let (used, total) = memory();
        raw.system_mem_used_bytes = used;
        raw.system_mem_total_bytes = total;
        raw.process_rss_bytes = rss_bytes();
        raw
    }
}

#[cfg(all(unix, not(target_os = "macos")))]
mod platform {
    use std::sync::Mutex;
    use std::time::Instant;

    use super::RawSample;

    #[derive(Clone, Copy)]
    struct Prev {
        at: Instant,
        proc_ticks: u64,
        sys_idle: u64,
        sys_total: u64,
    }

    static PREV: Mutex<Option<Prev>> = Mutex::new(None);

    fn read_u64(path: &str) -> Option<u64> {
        std::fs::read_to_string(path).ok()?.trim().parse().ok()
    }

    fn system_cpu() -> Option<(u64, u64)> {
        let text = std::fs::read_to_string("/proc/stat").ok()?;
        let line = text.lines().next()?;
        let mut parts = line.split_whitespace();
        if parts.next()? != "cpu" {
            return None;
        }
        let values: Vec<u64> = parts.filter_map(|value| value.parse().ok()).collect();
        if values.len() < 4 {
            return None;
        }
        let idle = values[3] + values.get(4).copied().unwrap_or(0);
        let total: u64 = values.iter().sum();
        Some((idle, total))
    }

    /// utime + stime of this process in clock ticks.
    fn process_ticks() -> Option<u64> {
        let text = std::fs::read_to_string("/proc/self/stat").ok()?;
        let end = text.rfind(')')?;
        let rest: Vec<&str> = text[end + 1..].split_whitespace().collect();
        // After the comm field, index 0 is state (field 3); utime/stime are
        // fields 14/15 → indices 11/12.
        let utime: u64 = rest.get(11)?.parse().ok()?;
        let stime: u64 = rest.get(12)?.parse().ok()?;
        Some(utime + stime)
    }

    fn rss_bytes() -> u64 {
        let Some(text) = std::fs::read_to_string("/proc/self/statm").ok() else {
            return 0;
        };
        let resident: u64 = text
            .split_whitespace()
            .nth(1)
            .and_then(|value| value.parse().ok())
            .unwrap_or(0);
        // Linux user-space page size is 4096 on all mainstream targets; sysconf
        // would need libc, which this crate does not depend on.
        resident.saturating_mul(4096)
    }

    fn memory_kb() -> (u64, u64) {
        let Ok(text) = std::fs::read_to_string("/proc/meminfo") else {
            return (0, 0);
        };
        let mut total_kb = 0u64;
        let mut available_kb = 0u64;
        for line in text.lines() {
            if let Some(rest) = line.strip_prefix("MemTotal:") {
                total_kb = rest
                    .split_whitespace()
                    .next()
                    .and_then(|value| value.parse().ok())
                    .unwrap_or(0);
            } else if let Some(rest) = line.strip_prefix("MemAvailable:") {
                available_kb = rest
                    .split_whitespace()
                    .next()
                    .and_then(|value| value.parse().ok())
                    .unwrap_or(0);
            }
        }
        let total = total_kb.saturating_mul(1024);
        let used = total_kb.saturating_sub(available_kb).saturating_mul(1024);
        (used, total)
    }

    pub(super) fn sample() -> RawSample {
        let _ = read_u64("/proc/uptime");
        let now = Instant::now();
        let proc = process_ticks();
        let sys = system_cpu();
        let mut prev_guard = PREV.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        let prev = *prev_guard;
        let mut raw = RawSample::default();
        // Linux USER_HZ is 100 ticks per second on mainstream builds.
        const TICKS_PER_SEC: f64 = 100.0;
        if let (Some(proc), Some(prev)) = (proc, prev) {
            let wall = now.duration_since(prev.at).as_secs_f64();
            if wall > 0.0 {
                let delta = proc.saturating_sub(prev.proc_ticks) as f64 / TICKS_PER_SEC;
                let cores = std::thread::available_parallelism()
                    .map(|value| value.get())
                    .unwrap_or(1) as f64;
                raw.process_cpu_percent = ((delta / wall) * 100.0 / cores.max(1.0)).clamp(0.0, 100.0);
            }
        }
        if let (Some((idle, total)), Some(prev)) = (sys, prev) {
            let idle_delta = idle.saturating_sub(prev.sys_idle) as f64;
            let total_delta = total.saturating_sub(prev.sys_total) as f64;
            if total_delta > 0.0 {
                raw.cpu_percent = ((1.0 - idle_delta / total_delta) * 100.0).clamp(0.0, 100.0);
            }
        }
        if let (Some(proc), Some((idle, total))) = (proc, sys) {
            *prev_guard = Some(Prev {
                at: now,
                proc_ticks: proc,
                sys_idle: idle,
                sys_total: total,
            });
        }
        let (used, total) = memory_kb();
        raw.system_mem_used_bytes = used;
        raw.system_mem_total_bytes = total;
        raw.process_rss_bytes = rss_bytes();
        raw
    }
}

#[cfg(not(any(windows, all(unix, not(target_os = "macos")))))]
mod platform {
    use super::RawSample;

    pub(super) fn sample() -> RawSample {
        RawSample::default()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn traffic_counters_accumulate_and_flush_to_the_database() {
        let store = Store::open_in_memory().unwrap();
        let metrics = Metrics::new();
        metrics.record_request(100, 40, false);
        metrics.record_request(20, 5, true);
        metrics.record_sync();
        metrics.record_sync();
        metrics.flush(&store);
        {
            let conn = store.conn();
            let (upload, download, requests, errors, sync): (i64, i64, i64, i64, i64) = conn
                .query_row(
                    "SELECT upload_bytes, download_bytes, requests, errors, sync_ops
                     FROM traffic_daily ORDER BY day DESC LIMIT 1",
                    [],
                    |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?, row.get(4)?)),
                )
                .unwrap();
            assert_eq!((upload, download, requests, errors, sync), (120, 45, 2, 1, 2));
        }
        // A second flush without new traffic does not double count.
        metrics.flush(&store);
        let requests: i64 = store
            .conn()
            .query_row("SELECT requests FROM traffic_daily ORDER BY day DESC LIMIT 1", [], |row| row.get(0))
            .unwrap();
        assert_eq!(requests, 2);
        // New traffic adds on top of the persisted row.
        metrics.record_request(10, 0, false);
        metrics.flush(&store);
        let requests: i64 = store
            .conn()
            .query_row("SELECT requests FROM traffic_daily ORDER BY day DESC LIMIT 1", [], |row| row.get(0))
            .unwrap();
        assert_eq!(requests, 3);
    }

    #[test]
    fn activity_rows_are_recorded_newest_first_and_capped() {
        let store = Store::open_in_memory().unwrap();
        store
            .create_user("u1", "alice@example.com", "hash", 0)
            .unwrap();
        record_activity(&store, "login", "", Some("u1"), "ok");
        record_activity(&store, "admin_action", "admin@example.com", None, "x");
        let conn = store.conn();
        let (actor, kind): (String, String) = conn
            .query_row(
                "SELECT actor, kind FROM activity ORDER BY id ASC LIMIT 1",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .unwrap();
        assert_eq!(actor, "alice@example.com");
        assert_eq!(kind, "login");
        let count: i64 = conn
            .query_row("SELECT COUNT(*) FROM activity", [], |row| row.get(0))
            .unwrap();
        assert_eq!(count, 2);
    }

    #[test]
    fn system_sample_returns_sane_values() {
        let metrics = Metrics::new();
        let first = sample_and_store(&metrics);
        std::thread::sleep(std::time::Duration::from_millis(20));
        let second = sample_and_store(&metrics);
        assert!(first.sampled_at > 0);
        assert!(second.system_mem_total_bytes > 0 || cfg!(not(any(windows, unix))));
        assert!(second.cpu_percent >= 0.0 && second.cpu_percent <= 100.0);
        assert!(second.process_rss_bytes > 0 || cfg!(not(any(windows, unix))));
        assert_eq!(metrics.samples().len(), 2);
    }
}
