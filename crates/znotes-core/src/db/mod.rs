//! SQLite storage layer for the Z-Notes index database.
//!
//! This module owns the single source of truth for the on-disk schema. It
//! provides:
//!
//! * [`open_db`] — open `<vault>/.znotes/index.db` in WAL mode with foreign
//!   keys enforced, then run pending migrations.
//! * Versioned, idempotent migrations ([`migrate`]).
//! * Explicit transaction helpers ([`begin_immediate`], [`with_transaction`]).
//! * Stable public row types ([`Node`], [`Block`], …) plus small, schema-level
//!   read accessors. Business CRUD belongs to the service layer (N8).
//!
//! The crate never depends on Tauri; callers pass a plain filesystem path.

pub mod attr;
pub mod block;
pub mod migrate;
pub mod node_type;
pub mod schema;
pub mod view;
pub mod whiteboard;

use std::path::Path;

use rusqlite::{Connection, OptionalExtension, Transaction, TransactionBehavior};
use thiserror::Error;

pub use migrate::{current_version, migrate, LATEST_VERSION};
pub use node_type::{
    NoteType, NoteTypeError, NoteTypeResult, SwitchOutcome, SwitchPlan, SwitchWarning,
    NOTE_TYPES,
};
pub use schema::{Attachment, Attribute, Block, Link, Node, NodeAttrValue, Relation, View};
pub use whiteboard::{
    sections_of, Section, WhiteboardCard, WhiteboardEdge, WhiteboardError, WhiteboardLayout,
    WhiteboardViewport, BODY_ANCHOR,
};

/// Errors raised by the database layer.
#[derive(Debug, Error)]
pub enum DbError {
    /// Underlying SQLite failure.
    #[error("sqlite error: {0}")]
    Sqlite(#[from] rusqlite::Error),
    /// Filesystem failure while creating the database directory.
    #[error("io error: {0}")]
    Io(#[from] std::io::Error),
    /// The database was written by a newer build than this one.
    #[error("database schema version {found} is newer than supported version {supported}")]
    SchemaTooNew { found: u32, supported: u32 },
    /// WAL mode could not be enabled for a file-backed database.
    #[error("failed to enable WAL journal mode (got `{0}`)")]
    WalNotEnabled(String),
}

/// Open (or create) the index database at `path` and bring its schema up to
/// date.
///
/// The parent directory is created if missing. For the canonical vault layout
/// pass `<vault>/.znotes/index.db`; `:memory:` is also accepted but WAL is only
/// available for file-backed databases.
pub fn open_db(path: impl AsRef<Path>) -> Result<Connection, DbError> {
    let path = path.as_ref();
    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() {
            std::fs::create_dir_all(parent)?;
        }
    }
    let mut conn = Connection::open(path)?;
    configure_connection(&conn)?;
    migrate(&mut conn)?;
    Ok(conn)
}

/// Apply the connection-level settings the rest of the layer relies on.
///
/// `journal_mode` is set through a query because SQLite reports the resulting
/// mode; `foreign_keys` is per-connection and must be enabled explicitly.
pub fn configure_connection(conn: &Connection) -> Result<(), DbError> {
    let mode: String = conn.query_row("PRAGMA journal_mode = WAL", [], |row| row.get(0))?;
    if !mode.eq_ignore_ascii_case("wal") && !is_memory_database(conn) {
        return Err(DbError::WalNotEnabled(mode));
    }
    conn.pragma_update(None, "foreign_keys", "ON")?;
    conn.pragma_update(None, "synchronous", "NORMAL")?;
    conn.busy_timeout(std::time::Duration::from_secs(5))?;
    Ok(())
}

fn is_memory_database(conn: &Connection) -> bool {
    conn.query_row("PRAGMA database_list", [], |row| row.get::<_, String>(2))
        .map(|path| path.is_empty())
        .unwrap_or(false)
}

/// Begin an `IMMEDIATE` transaction, taking the write lock up front.
///
/// Use this for write batches where waiting for a deferred lock upgrade would
/// risk `SQLITE_BUSY` midway through.
pub fn begin_immediate(conn: &mut Connection) -> Result<Transaction<'_>, DbError> {
    Ok(conn.transaction_with_behavior(TransactionBehavior::Immediate)?)
}

/// [`begin_immediate`] for callers that only hold a shared `&Connection`.
///
/// The transaction is the same `BEGIN IMMEDIATE`; only the compile-time
/// nested-transaction guarantee is lost (a nested begin fails at runtime
/// instead). Use it where the connection is borrowed immutably — e.g. the
/// autosave path, which receives a `&Connection` from the command layer — and
/// prefer [`begin_immediate`] everywhere a `&mut` borrow is available.
pub fn begin_immediate_unchecked(conn: &Connection) -> Result<Transaction<'_>, DbError> {
    Ok(Transaction::new_unchecked(
        conn,
        TransactionBehavior::Immediate,
    )?)
}

/// Run `f` inside a transaction, committing on success and rolling back on
/// error (the transaction is dropped without commit).
pub fn with_transaction<T, F>(conn: &mut Connection, f: F) -> Result<T, DbError>
where
    F: FnOnce(&Transaction<'_>) -> Result<T, DbError>,
{
    let tx = conn.transaction()?;
    let value = f(&tx)?;
    tx.commit()?;
    Ok(value)
}

/// Generate a random 128-bit identifier as 32 lowercase hex characters.
///
/// This is deliberately dependency-free (no `uuid` crate): the value only has
/// to be unique enough for cross-export references. It mixes wall-clock time,
/// the process id, a stack address, and an atomic counter through SplitMix64.
pub fn new_uid() -> String {
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::{SystemTime, UNIX_EPOCH};

    static COUNTER: AtomicU64 = AtomicU64::new(1);

    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos() as u64)
        .unwrap_or(0);
    let seq = COUNTER.fetch_add(0x9E37_79B9_7F4A_7C15, Ordering::Relaxed);
    let marker = 0u8;
    let addr = &marker as *const u8 as u64;
    let pid = std::process::id() as u64;

    let mut state = nanos ^ seq ^ addr.rotate_left(21) ^ (pid << 32);
    let mut out = String::with_capacity(32);
    for _ in 0..2 {
        state = state.wrapping_add(0x9E37_79B9_7F4A_7C15);
        let mut z = state;
        z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
        z ^= z >> 31;
        out.push_str(&format!("{z:016x}"));
    }
    out
}

/// Fetch one node by primary key.
pub fn get_node(conn: &Connection, id: i64) -> Result<Option<Node>, DbError> {
    Ok(conn
        .query_row(
            "SELECT id, uid, parent_id, type, title, icon, sort, created_at, updated_at, deleted \
             FROM nodes WHERE id = ?1",
            [id],
            Node::from_row,
        )
        .optional()?)
}

/// List the direct children of `parent_id` (`NULL` for roots), ordered by sort
/// position then id. Deleted nodes are included; filtering is a service-layer
/// concern.
pub fn child_nodes(conn: &Connection, parent_id: Option<i64>) -> Result<Vec<Node>, DbError> {
    let mut stmt = conn.prepare(
        "SELECT id, uid, parent_id, type, title, icon, sort, created_at, updated_at, deleted \
         FROM nodes WHERE parent_id IS ?1 ORDER BY sort, id",
    )?;
    let rows = stmt.query_map([parent_id], Node::from_row)?;
    Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
}

/// Fetch one attachment by primary key.
pub fn get_attachment(conn: &Connection, id: i64) -> Result<Option<Attachment>, DbError> {
    Ok(conn
        .query_row(
            &format!(
                "SELECT {} FROM attachments WHERE id = ?1",
                Attachment::COLUMNS
            ),
            [id],
            Attachment::from_row,
        )
        .optional()?)
}

/// List attachments belonging to a node, ordered by id.
pub fn attachments_for_node(conn: &Connection, node_id: i64) -> Result<Vec<Attachment>, DbError> {
    let mut stmt = conn.prepare(&format!(
        "SELECT {} FROM attachments WHERE node_id = ?1 ORDER BY id",
        Attachment::COLUMNS
    ))?;
    let rows = stmt.query_map([node_id], Attachment::from_row)?;
    Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
}

/// Find the attachment row recorded at a vault-relative cache path.
///
/// Both sides are compared with `/` separators so Windows-style rows still
/// match the normalized paths used by the attachment commands.
pub fn find_attachment_by_vault_path(
    conn: &Connection,
    relative_path: &str,
) -> Result<Option<Attachment>, DbError> {
    let normalized = relative_path.replace('\\', "/");
    Ok(conn
        .query_row(
            &format!(
                "SELECT {} FROM attachments \
                 WHERE REPLACE(path, '\\', '/') = ?1 ORDER BY id LIMIT 1",
                Attachment::COLUMNS
            ),
            [normalized],
            Attachment::from_row,
        )
        .optional()?)
}

/// Insert a payload into `blobs` unless its hash is already stored.
///
/// The first bytes seen for a hash win: every later reference reuses the same
/// row, which is what makes attachment de-duplication exact rather than
/// name-based. `mime` is informational.
pub fn insert_blob(
    conn: &Connection,
    hash: &str,
    mime: Option<&str>,
    size: i64,
    data: &[u8],
) -> Result<(), DbError> {
    conn.execute(
        "INSERT OR IGNORE INTO blobs (hash, mime, size, data) VALUES (?1, ?2, ?3, ?4)",
        rusqlite::params![hash, mime, size, data],
    )?;
    Ok(())
}

/// Whether a blob with `hash` exists.
pub fn blob_exists(conn: &Connection, hash: &str) -> Result<bool, DbError> {
    let found: Option<i64> = conn
        .query_row("SELECT 1 FROM blobs WHERE hash = ?1", [hash], |row| {
            row.get(0)
        })
        .optional()?;
    Ok(found.is_some())
}

/// Read a blob's bytes, or `None` when it is not stored.
pub fn blob_bytes(conn: &Connection, hash: &str) -> Result<Option<Vec<u8>>, DbError> {
    Ok(conn
        .query_row("SELECT data FROM blobs WHERE hash = ?1", [hash], |row| {
            row.get(0)
        })
        .optional()?)
}

/// List outgoing links of a block, ordered by id.
pub fn links_from_block(conn: &Connection, block_id: i64) -> Result<Vec<Link>, DbError> {
    let mut stmt = conn.prepare(
        "SELECT id, src_block_id, target, dst_node_id, created_at \
         FROM links WHERE src_block_id = ?1 ORDER BY id",
    )?;
    let rows = stmt.query_map([block_id], Link::from_row)?;
    Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
}

/// Fetch the relation rows touching a node (either endpoint).
pub fn relations_for_node(conn: &Connection, node_id: i64) -> Result<Vec<Relation>, DbError> {
    let mut stmt = conn.prepare(
        "SELECT id, uid, from_node_id, to_node_id, type, created_at \
         FROM relations WHERE from_node_id = ?1 OR to_node_id = ?1 ORDER BY id",
    )?;
    let rows = stmt.query_map([node_id], Relation::from_row)?;
    Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
}
