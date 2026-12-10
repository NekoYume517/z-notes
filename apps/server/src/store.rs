//! Persistence for the sync server.
//!
//! The store keeps two kinds of state:
//!
//! * **Documents** — for every `doc_id` the *merged* `yrs` state encoded as a
//!   v1 update. Replaying that blob into an empty [`DocRegistry`] reconstructs
//!   the document exactly, so the server only ever has to persist one row per
//!   document.
//! * **Shares** — anonymous access tokens. Only a SHA-256 hash of each token is
//!   stored; the plaintext token is returned exactly once when it is minted and
//!   never persisted or logged.
//!
//! # Backends
//!
//! `Store::open` dispatches on the database URL. `sqlite:` URLs (and plain file
//! paths, including `:memory:`) use the bundled SQLite engine. `postgres://`
//! URLs are rejected with a clear error: the `postgres` cargo feature is
//! reserved, and the schema/APIs here are written so a second backend can be
//! added without touching the HTTP or WebSocket layers. Sharing one SQL subset
//! (UPSERT, `INTEGER`/`BLOB`) keeps the migration list portable.
//!
//! # Migrations
//!
//! [`Store::open`] always runs [`Store::migrate`] before returning, so a fresh
//! database (and the Docker volume) is initialised on startup. Applied versions
//! are recorded in `schema_migrations`; re-running is a no-op.

use std::fmt;
use std::path::Path;
#[cfg(test)]
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use thiserror::Error;

/// Current schema version (highest applied migration).
pub const SCHEMA_VERSION: i64 = 1;

/// Errors surfaced by the persistence layer.
#[derive(Debug, Error)]
pub enum StoreError {
    /// An embedded SQLite failure.
    #[error("sqlite error: {0}")]
    Sqlite(#[from] rusqlite::Error),
    /// The requested backend is not implemented in this build.
    #[error("unsupported database backend: {0}")]
    Unsupported(String),
    /// A stored row could not be interpreted.
    #[error("corrupt store data: {0}")]
    Corrupt(String),
    /// A blocking task panicked or was cancelled.
    #[error("store task failed: {0}")]
    Task(String),
}

/// What a share token is allowed to do.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Permission {
    /// Subscribe and read updates, but never write.
    Read,
    /// Full read/write access.
    Write,
}

impl Permission {
    /// Canonical storage / wire name.
    pub fn as_str(self) -> &'static str {
        match self {
            Permission::Read => "read",
            Permission::Write => "write",
        }
    }

    /// Parse a permission, rejecting anything outside the closed set.
    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "read" => Some(Permission::Read),
            "write" => Some(Permission::Write),
            _ => None,
        }
    }

    /// Whether this permission allows sending CRDT updates.
    pub fn can_write(self) -> bool {
        matches!(self, Permission::Write)
    }
}

/// A share row as stored in the database.
///
/// The plaintext token is intentionally absent: it exists only in the mint
/// response. `Debug` redacts `token_hash` so a stray `{:?}` cannot leak it.
#[derive(Clone, PartialEq, Eq)]
pub struct ShareRecord {
    pub share_id: String,
    pub doc_id: String,
    pub token_hash: String,
    pub permission: Permission,
    pub expires_at: Option<i64>,
    pub revoked: bool,
    pub created_at: i64,
}

impl fmt::Debug for ShareRecord {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ShareRecord")
            .field("share_id", &self.share_id)
            .field("doc_id", &self.doc_id)
            .field("token_hash", &"<redacted>")
            .field("permission", &self.permission)
            .field("expires_at", &self.expires_at)
            .field("revoked", &self.revoked)
            .field("created_at", &self.created_at)
            .finish()
    }
}

/// A share to insert (hash already computed by `share.rs`).
#[derive(Debug, Clone)]
pub struct NewShare {
    pub share_id: String,
    pub doc_id: String,
    pub token_hash: String,
    pub permission: Permission,
    pub expires_at: Option<i64>,
    pub created_at: i64,
}

/// Unix seconds, clamped to `i64`.
pub fn now_unix() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| i64::try_from(d.as_secs()).unwrap_or(i64::MAX))
        .unwrap_or(0)
}

const MIGRATIONS: &[(i64, &str)] = &[(
    1,
    r#"
    CREATE TABLE IF NOT EXISTS documents (
        doc_id     TEXT PRIMARY KEY,
        update_v1  BLOB NOT NULL,
        updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS shares (
        share_id   TEXT PRIMARY KEY,
        doc_id     TEXT NOT NULL,
        token_hash TEXT NOT NULL UNIQUE,
        permission TEXT NOT NULL CHECK (permission IN ('read', 'write')),
        expires_at INTEGER,
        revoked    INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS shares_by_doc ON shares (doc_id);
    "#,
)];

/// SQLite-backed store. Cloneable handle over one shared connection.
#[derive(Clone)]
pub struct Store {
    conn: Arc<Mutex<Connection>>,
    /// `get_share` call counter. Test builds only: the read path's liveness
    /// cache must be provably avoiding the database, not just avoiding an
    /// obvious code path.
    #[cfg(test)]
    share_lookups: Arc<AtomicU64>,
}

impl fmt::Debug for Store {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Store").finish_non_exhaustive()
    }
}

impl Store {
    /// Open a store from a URL-ish string.
    ///
    /// Accepted forms: `sqlite://<path>`, a plain file path, or `:memory:`.
    /// `postgres://` / `postgresql://` are reserved and rejected explicitly.
    pub fn open(database_url: &str) -> Result<Self, StoreError> {
        if database_url.starts_with("postgres://") || database_url.starts_with("postgresql://") {
            #[cfg(feature = "postgres")]
            {
                return Err(StoreError::Unsupported(
                    "the `postgres` feature is reserved but the Postgres backend is not \
                     implemented yet; use a sqlite database path"
                        .into(),
                ));
            }
            #[cfg(not(feature = "postgres"))]
            {
                return Err(StoreError::Unsupported(
                    "postgres databases require the `postgres` cargo feature (reserved, not \
                     implemented yet); use a sqlite database path for now"
                        .into(),
                ));
            }
        }
        let path = database_url.strip_prefix("sqlite://").unwrap_or(database_url);
        Self::open_sqlite(path)
    }

    /// Open (and migrate) a SQLite database. `:memory:` is accepted.
    pub fn open_sqlite(path: impl AsRef<Path>) -> Result<Self, StoreError> {
        let path = path.as_ref();
        if path != Path::new(":memory:") {
            if let Some(parent) = path.parent() {
                if !parent.as_os_str().is_empty() {
                    std::fs::create_dir_all(parent).map_err(|e| {
                        StoreError::Unsupported(format!(
                            "cannot create database directory {}: {e}",
                            parent.display()
                        ))
                    })?;
                }
            }
        }
        let conn = Connection::open(path)?;
        conn.busy_timeout(Duration::from_secs(5))?;
        // WAL is a no-op (and returns "memory") for in-memory databases.
        let _ = conn.query_row("PRAGMA journal_mode = WAL", [], |row| row.get::<_, String>(0));
        conn.execute_batch("PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON;")?;
        let store = Self {
            conn: Arc::new(Mutex::new(conn)),
            #[cfg(test)]
            share_lookups: Arc::new(AtomicU64::new(0)),
        };
        store.migrate()?;
        Ok(store)
    }

    /// Open an in-memory database (tests).
    pub fn open_in_memory() -> Result<Self, StoreError> {
        Self::open_sqlite(":memory:")
    }

    fn conn(&self) -> MutexGuard<'_, Connection> {
        // A panic while holding the connection mutex does not corrupt the data
        // model (SQLite rolls back), so recover instead of panicking handlers.
        self.conn.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// Apply pending schema migrations. Idempotent.
    pub fn migrate(&self) -> Result<i64, StoreError> {
        let mut conn = self.conn();
        conn.execute_batch(
            "CREATE TABLE IF NOT EXISTS schema_migrations (
                 version    INTEGER PRIMARY KEY,
                 applied_at INTEGER NOT NULL
             );",
        )?;
        let mut current: i64 = conn.query_row(
            "SELECT COALESCE(MAX(version), 0) FROM schema_migrations",
            [],
            |row| row.get(0),
        )?;
        for (version, sql) in MIGRATIONS {
            if *version <= current {
                continue;
            }
            let tx = conn.transaction()?;
            tx.execute_batch(sql)?;
            tx.execute(
                "INSERT INTO schema_migrations (version, applied_at) VALUES (?1, ?2)",
                params![version, now_unix()],
            )?;
            tx.commit()?;
            current = *version;
        }
        Ok(current)
    }

    /// Highest applied schema version.
    pub fn schema_version(&self) -> Result<i64, StoreError> {
        let conn = self.conn();
        Ok(conn.query_row(
            "SELECT COALESCE(MAX(version), 0) FROM schema_migrations",
            [],
            |row| row.get(0),
        )?)
    }

    /// `SELECT 1` — used by `/healthz`.
    pub fn ping(&self) -> Result<(), StoreError> {
        let conn = self.conn();
        conn.query_row("SELECT 1", [], |row| row.get::<_, i64>(0))?;
        Ok(())
    }

    /// Persist the merged state of a document.
    pub fn save_doc(&self, doc_id: &str, update_v1: &[u8]) -> Result<(), StoreError> {
        let conn = self.conn();
        conn.execute(
            "INSERT INTO documents (doc_id, update_v1, updated_at) VALUES (?1, ?2, ?3)
             ON CONFLICT(doc_id) DO UPDATE SET update_v1 = excluded.update_v1,
                                               updated_at = excluded.updated_at",
            params![doc_id, update_v1, now_unix()],
        )?;
        Ok(())
    }

    /// Load one document's merged state, if present.
    pub fn load_doc(&self, doc_id: &str) -> Result<Option<Vec<u8>>, StoreError> {
        let conn = self.conn();
        Ok(conn
            .query_row(
                "SELECT update_v1 FROM documents WHERE doc_id = ?1",
                params![doc_id],
                |row| row.get::<_, Vec<u8>>(0),
            )
            .optional()?)
    }

    /// Insert a share row. The token hash must be unique.
    pub fn insert_share(&self, share: &NewShare) -> Result<(), StoreError> {
        let conn = self.conn();
        conn.execute(
            "INSERT INTO shares (share_id, doc_id, token_hash, permission, expires_at, revoked, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, 0, ?6)",
            params![
                share.share_id,
                share.doc_id,
                share.token_hash,
                share.permission.as_str(),
                share.expires_at,
                share.created_at
            ],
        )?;
        Ok(())
    }

    /// Look up a share by its public id.
    pub fn get_share(&self, share_id: &str) -> Result<Option<ShareRecord>, StoreError> {
        #[cfg(test)]
        self.share_lookups.fetch_add(1, Ordering::Relaxed);
        let conn = self.conn();
        let row = conn
            .query_row(
                "SELECT share_id, doc_id, token_hash, permission, expires_at, revoked, created_at
                 FROM shares WHERE share_id = ?1",
                params![share_id],
                row_to_share,
            )
            .optional()?;
        row.transpose()
    }

    /// Mark a share as revoked. Returns whether a live row was changed.
    pub fn revoke_share(&self, share_id: &str) -> Result<bool, StoreError> {
        let conn = self.conn();
        let changed = conn.execute(
            "UPDATE shares SET revoked = 1 WHERE share_id = ?1 AND revoked = 0",
            params![share_id],
        )?;
        Ok(changed > 0)
    }

    /// Move a share's expiry into the past (tests: exercise the read-path check
    /// without sleeping through a real TTL).
    #[cfg(test)]
    pub fn expire_share_now(&self, share_id: &str) -> Result<bool, StoreError> {
        let conn = self.conn();
        let changed = conn.execute(
            "UPDATE shares SET expires_at = ?2 WHERE share_id = ?1",
            params![share_id, now_unix()],
        )?;
        Ok(changed > 0)
    }

    /// Change a share's permission (tests: exercise a live downgrade).
    #[cfg(test)]
    pub fn set_share_permission(
        &self,
        share_id: &str,
        permission: Permission,
    ) -> Result<bool, StoreError> {
        let conn = self.conn();
        let changed = conn.execute(
            "UPDATE shares SET permission = ?2 WHERE share_id = ?1",
            params![share_id, permission.as_str()],
        )?;
        Ok(changed > 0)
    }

    /// All share rows, newest first. Tokens are never included.
    pub fn list_shares(&self) -> Result<Vec<ShareRecord>, StoreError> {
        let conn = self.conn();
        let mut statement = conn.prepare(
            "SELECT share_id, doc_id, token_hash, permission, expires_at, revoked, created_at
             FROM shares ORDER BY created_at DESC, share_id ASC",
        )?;
        let rows = statement.query_map([], row_to_share)?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row??);
        }
        Ok(out)
    }

    // ---- async wrappers (blocking SQLite work on the blocking pool) --------

    /// How many `get_share` lookups this store has served (tests only: proves
    /// the read path hit the liveness cache instead of the database).
    #[cfg(test)]
    pub fn share_lookup_count(&self) -> u64 {
        self.share_lookups.load(Ordering::Relaxed)
    }

    /// Async [`Store::ping`].
    pub async fn ping_async(self: &Arc<Self>) -> Result<(), StoreError> {
        let store = Arc::clone(self);
        spawn_blocking(move || store.ping()).await
    }
}

async fn spawn_blocking<T: Send + 'static>(
    work: impl FnOnce() -> Result<T, StoreError> + Send + 'static,
) -> Result<T, StoreError> {
    tokio::task::spawn_blocking(work)
        .await
        .map_err(|e| StoreError::Task(e.to_string()))?
}

fn row_to_share(row: &rusqlite::Row<'_>) -> rusqlite::Result<Result<ShareRecord, StoreError>> {
    let share_id: String = row.get(0)?;
    let doc_id: String = row.get(1)?;
    let token_hash: String = row.get(2)?;
    let permission_raw: String = row.get(3)?;
    let expires_at: Option<i64> = row.get(4)?;
    let revoked: i64 = row.get(5)?;
    let created_at: i64 = row.get(6)?;
    let Some(permission) = Permission::parse(&permission_raw) else {
        return Ok(Err(StoreError::Corrupt(format!(
            "unknown permission `{permission_raw}`"
        ))));
    };
    Ok(Ok(ShareRecord {
        share_id,
        doc_id,
        token_hash,
        permission,
        expires_at,
        revoked: revoked != 0,
        created_at,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_share(id: &str) -> NewShare {
        NewShare {
            share_id: id.to_string(),
            doc_id: "note-1".to_string(),
            token_hash: format!("hash-{id}"),
            permission: Permission::Read,
            expires_at: None,
            created_at: now_unix(),
        }
    }

    #[test]
    fn migrations_are_idempotent_and_recorded() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("nested").join("znotes.sqlite");
        let store = Store::open_sqlite(&path).unwrap();
        assert_eq!(store.schema_version().unwrap(), SCHEMA_VERSION);
        drop(store);

        // Re-opening the same file must not fail or re-apply migrations.
        let store = Store::open_sqlite(&path).unwrap();
        assert_eq!(store.schema_version().unwrap(), SCHEMA_VERSION);
        assert_eq!(store.migrate().unwrap(), SCHEMA_VERSION);
        store.ping().unwrap();
    }

    #[test]
    fn documents_roundtrip() {
        let store = Store::open_in_memory().unwrap();
        assert_eq!(store.load_doc("note-1").unwrap(), None);
        store.save_doc("note-1", &[1, 2, 3]).unwrap();
        assert_eq!(store.load_doc("note-1").unwrap(), Some(vec![1, 2, 3]));
        // Upsert replaces the previous merged state.
        store.save_doc("note-1", &[9]).unwrap();
        assert_eq!(store.load_doc("note-1").unwrap(), Some(vec![9]));
    }

    #[test]
    fn shares_roundtrip_and_revoke() {
        let store = Store::open_in_memory().unwrap();
        let share = sample_share("share-a");
        store.insert_share(&share).unwrap();

        let loaded = store.get_share("share-a").unwrap().expect("share exists");
        assert_eq!(loaded.doc_id, "note-1");
        assert_eq!(loaded.permission, Permission::Read);
        assert!(!loaded.revoked);
        assert_eq!(loaded.token_hash, "hash-share-a");

        assert!(store.revoke_share("share-a").unwrap());
        assert!(!store.revoke_share("share-a").unwrap());
        assert!(store.get_share("share-a").unwrap().unwrap().revoked);

        assert!(store.insert_share(&sample_share("share-b")).is_ok());
        assert_eq!(store.list_shares().unwrap().len(), 2);
    }

    #[test]
    fn debug_output_redacts_token_hash() {
        let record = ShareRecord {
            share_id: "s1".into(),
            doc_id: "note-1".into(),
            token_hash: "super-secret-hash".into(),
            permission: Permission::Write,
            expires_at: None,
            revoked: false,
            created_at: 0,
        };
        let debug = format!("{record:?}");
        assert!(!debug.contains("super-secret-hash"), "{debug}");
    }

    #[test]
    fn sqlite_urls_and_postgres_urls() {
        let store = Store::open("sqlite://:memory:").unwrap();
        store.ping().unwrap();
        let err = Store::open("postgres://localhost/znotes").unwrap_err();
        assert!(matches!(err, StoreError::Unsupported(_)));
    }
}
