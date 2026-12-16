//! Tauri commands for the trash, restore and 30-day retention (N21).
//!
//! Thin wrappers over [`znotes_core::trash`]. Every command opens the vault's
//! index database by path (except the filesystem-only listing) and maps
//! [`znotes_core::trash::TrashError`] onto the shared [`AppError`] contract.
//!
//! The retention sweep runs once per successful
//! [`crate::commands::vault::open_vault`]: that command knows the real index
//! database path, so it schedules [`spawn_startup_trash_cleanup`] on a
//! background thread after the vault is open. [`spawn_startup_cleanup_from_env`]
//! stays as a fallback for launchers that pin a database through
//! `ZNOTES_DB_PATH` (and for the `run` setup hook), and the frontend can invoke
//! [`purge_trash`] explicitly. All three paths call the same core sweep.

use std::collections::HashSet;
use std::path::PathBuf;
use std::sync::{Mutex, OnceLock};

use serde::{Deserialize, Serialize};
use specta::Type;

use znotes_core::db::open_db;
use znotes_core::trash::{self as core_trash, PurgeReport, TrashEntry, TrashError};

use super::tree::{map_db_error, map_open_error};
use super::views::NodeDto;
use super::{AppError, ErrorCode};

/// Environment variable naming an index database to sweep on launch.
///
/// This is only a fallback: a normal desktop launch sweeps the vault that
/// [`crate::commands::vault::open_vault`] reports, without any environment
/// variable being set.
pub const STARTUP_DB_ENV: &str = "ZNOTES_DB_PATH";

/* -------------------------------------------------------------------------- */
/* Wire types                                                                  */
/* -------------------------------------------------------------------------- */

/// One recoverable trash item.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
pub struct TrashEntryDto {
    /// Stable id of the deleted node (also the snapshot file name).
    pub uid: String,
    pub node_id: i32,
    pub title: String,
    pub node_type: String,
    pub original_parent_id: Option<i32>,
    pub original_sort: i32,
    /// Tree path at deletion time (`项目 / 路线图`).
    pub original_path: String,
    pub deleted_at: String,
    pub node_count: i32,
    pub block_count: i32,
}

impl From<TrashEntry> for TrashEntryDto {
    fn from(entry: TrashEntry) -> Self {
        Self {
            uid: entry.uid,
            node_id: entry.node_id as i32,
            title: entry.title,
            node_type: entry.node_type,
            original_parent_id: entry.original_parent_id.map(|parent| parent as i32),
            original_sort: entry.original_sort as i32,
            original_path: entry.original_path,
            deleted_at: entry.deleted_at,
            node_count: entry.node_count as i32,
            block_count: entry.block_count as i32,
        }
    }
}

/// The outcome of one retention sweep.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Type)]
pub struct PurgeReportDto {
    pub scanned: i32,
    pub purged: i32,
}

impl From<PurgeReport> for PurgeReportDto {
    fn from(report: PurgeReport) -> Self {
        Self {
            scanned: report.scanned as i32,
            purged: report.purged as i32,
        }
    }
}

/* -------------------------------------------------------------------------- */
/* Error mapping                                                               */
/* -------------------------------------------------------------------------- */

/// Map a core [`TrashError`] onto the shared [`AppError`] contract.
pub(crate) fn map_trash_error(error: TrashError) -> AppError {
    match error {
        TrashError::Invalid(message) => AppError::new(ErrorCode::InvalidQuery, message),
        TrashError::NotFound(what) => {
            AppError::new(ErrorCode::NotFound, format!("{what} not found"))
        }
        TrashError::Sqlite(error) => {
            AppError::with_detail(ErrorCode::Internal, "database error", error.to_string())
        }
        TrashError::Db(error) => map_db_error(error),
        TrashError::Io(error) => {
            AppError::with_detail(ErrorCode::Io, "trash I/O error", error.to_string())
        }
        TrashError::Record(message) => {
            AppError::with_detail(ErrorCode::Internal, "invalid trash record", message)
        }
    }
}

/* -------------------------------------------------------------------------- */
/* Commands                                                                    */
/* -------------------------------------------------------------------------- */

/// List every recoverable item, newest deletion first.
#[tauri::command]
pub fn list_trash(db_path: String) -> Result<Vec<TrashEntryDto>, AppError> {
    core_trash::list_trash(&db_path)
        .map(|entries| entries.into_iter().map(TrashEntryDto::from).collect())
        .map_err(map_trash_error)
}

/// Soft-delete a node and its subtree into `.znotes/trash`.
#[tauri::command]
pub fn trash_node(db_path: String, id: i32) -> Result<TrashEntryDto, AppError> {
    let conn = open_db(&db_path).map_err(map_open_error)?;
    core_trash::trash_node(&conn, &db_path, i64::from(id))
        .map(TrashEntryDto::from)
        .map_err(map_trash_error)
}

/// Restore a trashed item by its `uid`; a title conflict gets a ` (n)` suffix.
#[tauri::command]
pub fn restore_trash(db_path: String, uid: String) -> Result<NodeDto, AppError> {
    let conn = open_db(&db_path).map_err(map_open_error)?;
    core_trash::restore_node(&conn, &db_path, &uid)
        .map(NodeDto::from)
        .map_err(map_trash_error)
}

/// Permanently delete one trashed item by its `uid`, regardless of its age.
///
/// This is the manual "永久删除" action in the trash panel: the snapshot and
/// the soft-deleted rows are physically removed without waiting for the
/// 30-day retention sweep.
#[tauri::command]
pub fn purge_trash_entry(db_path: String, uid: String) -> Result<PurgeReportDto, AppError> {
    let conn = open_db(&db_path).map_err(map_open_error)?;
    core_trash::purge_entry(&conn, &db_path, &uid)
        .map(PurgeReportDto::from)
        .map_err(map_trash_error)
}

/// Run the retention sweep now. `retention_days` defaults to 30.
#[tauri::command]
pub fn purge_trash(
    db_path: String,
    retention_days: Option<i32>,
) -> Result<PurgeReportDto, AppError> {
    let days = retention_days
        .map(i64::from)
        .unwrap_or(core_trash::RETENTION_DAYS);
    let conn = open_db(&db_path).map_err(map_open_error)?;
    core_trash::purge_expired(&conn, &db_path, days)
        .map(PurgeReportDto::from)
        .map_err(map_trash_error)
}

/* -------------------------------------------------------------------------- */
/* Startup                                                                     */
/* -------------------------------------------------------------------------- */

/// The canonical key a database is deduplicated by: its canonical path when it
/// exists, otherwise the spelling the caller passed.
fn sweep_key(db_path: &str) -> PathBuf {
    std::fs::canonicalize(db_path).unwrap_or_else(|_| PathBuf::from(db_path))
}

/// Claim the one startup sweep slot for `db_path`; `false` when this process
/// already scheduled one for the same database.
///
/// [`crate::commands::vault::open_vault`] succeeds on every call, including a
/// re-open of the vault that is already current, so without this each call
/// would spawn another background thread. The sweep itself is idempotent, but
/// the thread is not free.
fn claim_sweep_slot(db_path: &str) -> bool {
    static SCHEDULED: OnceLock<Mutex<HashSet<PathBuf>>> = OnceLock::new();
    let scheduled = SCHEDULED.get_or_init(|| Mutex::new(HashSet::new()));
    let mut scheduled = scheduled
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    scheduled.insert(sweep_key(db_path))
}

/// Spawn the 30-day retention sweep on a background thread.
///
/// Errors are logged rather than propagated: a startup sweep must never block
/// or fail the app. Only the first call per index database in this process
/// spawns a thread; later calls for the same path are no-ops.
pub fn spawn_startup_trash_cleanup(db_path: impl Into<String>) {
    let db_path = db_path.into();
    if !claim_sweep_slot(&db_path) {
        return;
    }
    std::thread::spawn(move || match open_db(&db_path) {
        Ok(conn) => {
            if let Err(error) = core_trash::cleanup_expired(&conn, &db_path) {
                eprintln!("trash retention sweep failed for `{db_path}`: {error}");
            }
        }
        Err(error) => {
            eprintln!("trash retention sweep skipped for `{db_path}`: {error}");
        }
    });
}

/// Launch hook (fallback): spawn the sweep when `ZNOTES_DB_PATH` names an
/// existing database, otherwise do nothing.
///
/// The primary trigger is [`crate::commands::vault::open_vault`], which knows
/// the vault the user actually opened; this path only helps non-desktop
/// launchers that pin a database up front.
pub fn spawn_startup_cleanup_from_env() {
    let Ok(path) = std::env::var(STARTUP_DB_ENV) else {
        return;
    };
    let path = path.trim();
    if path.is_empty() || !std::path::Path::new(path).is_file() {
        return;
    }
    spawn_startup_trash_cleanup(path.to_string());
}

/* -------------------------------------------------------------------------- */
/* Tests                                                                       */
/* -------------------------------------------------------------------------- */

#[cfg(test)]
mod tests {
    use super::*;

    /// `open_vault` may succeed repeatedly for the same vault; only the first
    /// call may claim a sweep slot, and the claim follows canonical spellings.
    #[test]
    fn startup_sweep_is_claimed_once_per_database() {
        let dir = std::env::temp_dir().join(format!(
            "znotes-n65-sweep-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let db = dir.join("index.db");
        std::fs::write(&db, b"").unwrap();

        let direct = db.to_string_lossy().into_owned();
        let dotted = dir.join(".").join("index.db");
        let dotted = dotted.to_string_lossy().into_owned();
        let other = dir.join("other.db").to_string_lossy().into_owned();

        assert!(claim_sweep_slot(&direct), "first open schedules the sweep");
        assert!(
            !claim_sweep_slot(&direct),
            "a re-open of the same database must not spawn a second thread"
        );
        assert!(
            !claim_sweep_slot(&dotted),
            "a different spelling of the same path is the same database"
        );
        assert!(
            claim_sweep_slot(&other),
            "a different database gets its own sweep"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }
}
