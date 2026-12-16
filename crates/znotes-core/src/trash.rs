//! Soft delete, restore and 30-day retention for the page tree (N21).
//!
//! Deleting a node does **not** destroy its content. [`trash_node`] writes a
//! snapshot of the whole subtree (nodes + blocks + the original tree path) to
//! `<vault>/.znotes/trash/<sha-256(uid)>.toml`, then marks the rows
//! `deleted = 1` so the tree and note list stop showing them while every block,
//! attribute and relation row stays in place. That makes a restore byte-exact:
//! [`restore_node`] only flips the rows back and re-attaches the node under its
//! original parent.
//!
//! The file name is derived by hashing the uid rather than using it verbatim.
//! A uid is imported from Markdown frontmatter, so it is untrusted: a value
//! like `../../config` would otherwise escape the trash directory and overwrite
//! an arbitrary `.toml` in the vault, and a non-ASCII uid would produce a name
//! that some platforms reject on restore. Hashing keeps every snapshot inside
//! the trash directory, under a fixed-length name, for any uid; the real uid is
//! still stored inside the record so [`restore_node`] keeps working by uid.
//! Snapshots from before this change (named `<uid>.toml`) are still readable:
//! [`load_record`] falls back to the legacy name for path-safe uids.
//!
//! If another active node already occupies the target path (same parent and
//! title), the restored title gains a ` (1)`, ` (2)`, … suffix instead of
//! overwriting anything.
//!
//! [`cleanup_expired`] is the startup entry point: it hard-deletes trash
//! records older than [`RETENTION_DAYS`] together with their still-deleted rows,
//! then removes the snapshot file.
//!
//! The module is Tauri-free: callers pass a [`rusqlite::Connection`] and the
//! path of the index database. The trash directory is the `trash/` sibling of
//! `index.db`, i.e. `<vault>/.znotes/trash`.

use std::collections::HashMap;
use std::path::{Path, PathBuf};

use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use thiserror::Error;

use crate::db::{self, block, Block, DbError, Node};

/// Directory name of the trash area inside `.znotes/`.
pub const TRASH_DIR_NAME: &str = "trash";
/// How long a trash record is kept before the startup cleanup removes it.
pub const RETENTION_DAYS: i64 = 30;
/// Version tag written into every snapshot so a future format change stays
/// readable.
pub const RECORD_VERSION: u32 = 1;

/// Errors produced by trash operations.
#[derive(Debug, Error)]
pub enum TrashError {
    /// Invalid caller input (bad id, empty retention, …).
    #[error("invalid input: {0}")]
    Invalid(String),
    /// A node or trash record does not exist.
    #[error("{0} not found")]
    NotFound(String),
    /// Underlying SQLite failure.
    #[error("sqlite error: {0}")]
    Sqlite(#[from] rusqlite::Error),
    /// Underlying database failure.
    #[error(transparent)]
    Db(#[from] DbError),
    /// Filesystem failure while reading or writing the trash area.
    #[error("io error: {0}")]
    Io(#[from] std::io::Error),
    /// A snapshot file exists but cannot be decoded, or no longer matches a
    /// database row.
    #[error("invalid trash record: {0}")]
    Record(String),
}

/// Convenience alias for results produced by this module.
pub type TrashResult<T> = Result<T, TrashError>;

/// A tree operation (the hard delete behind a purge) failed while sweeping.
///
/// The sweep only ever calls [`crate::tree::hard_delete_node`], so the invalid
/// / not-found variants cannot occur; they are folded into [`TrashError::Invalid`]
/// so this conversion never panics.
impl From<crate::tree::TreeError> for TrashError {
    fn from(error: crate::tree::TreeError) -> Self {
        use crate::tree::TreeError;

        match error {
            TreeError::Sqlite(error) => TrashError::Sqlite(error),
            TreeError::Db(error) => TrashError::Db(error),
            TreeError::Trash(error) => error,
            other => TrashError::Invalid(other.to_string()),
        }
    }
}

/// One recoverable item shown by the trash UI.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TrashEntry {
    /// Stable id of the node that was deleted (also the snapshot file name).
    pub uid: String,
    /// Rowid of the node at deletion time (informational).
    pub node_id: i64,
    pub title: String,
    pub node_type: String,
    /// Parent the node had when it was deleted.
    pub original_parent_id: Option<i64>,
    /// Sort position the node had among its siblings.
    pub original_sort: i64,
    /// Human-readable tree path (`A / B / title`).
    pub original_path: String,
    /// UTC timestamp of the delete (drives the 30-day retention window).
    pub deleted_at: String,
    /// Nodes in the snapshot (the item plus its subtree).
    pub node_count: usize,
    /// Blocks in the snapshot.
    pub block_count: usize,
}

impl From<&TrashRecord> for TrashEntry {
    fn from(record: &TrashRecord) -> Self {
        Self {
            uid: record.uid.clone(),
            node_id: record.node_id,
            title: record.title.clone(),
            node_type: record.node_type.clone(),
            original_parent_id: record.original_parent_id,
            original_sort: record.original_sort,
            original_path: record.original_path.clone(),
            deleted_at: record.deleted_at.clone(),
            node_count: record.nodes.len(),
            block_count: record.blocks.len(),
        }
    }
}

/// What one retention sweep did.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct PurgeReport {
    /// Snapshot files examined.
    pub scanned: usize,
    /// Snapshots removed (with their rows when still deleted).
    pub purged: usize,
}

/// The snapshot stored in `<vault>/.znotes/trash/<sha-256(uid)>.toml`. The real
/// `uid` is kept inside the record so a restore can address it by uid.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TrashRecord {
    pub version: u32,
    pub uid: String,
    pub node_id: i64,
    pub title: String,
    pub node_type: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub original_parent_id: Option<i64>,
    pub original_sort: i64,
    pub original_path: String,
    pub deleted_at: String,
    #[serde(default)]
    pub nodes: Vec<TrashNode>,
    #[serde(default)]
    pub blocks: Vec<TrashBlock>,
}

/// A node row as stored in the snapshot.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TrashNode {
    pub uid: String,
    pub node_type: String,
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_uid: Option<String>,
    pub sort: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub icon: Option<String>,
}

/// A block row as stored in the snapshot.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TrashBlock {
    pub uid: String,
    pub node_uid: String,
    pub block_type: String,
    pub sort: i64,
    pub content: String,
    pub props: String,
}

/* -------------------------------------------------------------------------- */
/* Paths                                                                       */
/* -------------------------------------------------------------------------- */

/// The trash directory that sits beside the index database
/// (`<vault>/.znotes/trash`).
pub fn trash_dir(db_path: impl AsRef<Path>) -> PathBuf {
    db_path
        .as_ref()
        .parent()
        .filter(|parent| !parent.as_os_str().is_empty())
        .map(Path::to_path_buf)
        .unwrap_or_else(|| PathBuf::from("."))
        .join(TRASH_DIR_NAME)
}

/// The on-disk file stem for a snapshot: the lowercase hex SHA-256 of the uid.
///
/// Fixed length (64 chars), pure `[0-9a-f]`, so it is a valid file name on every
/// platform and can never contain a path separator or `..`, no matter what the
/// (imported, untrusted) uid is. Collisions are cryptographically negligible.
fn snapshot_stem(uid: &str) -> String {
    use std::fmt::Write as _;

    let digest = Sha256::digest(uid.as_bytes());
    let mut hex = String::with_capacity(digest.len() * 2);
    for byte in digest {
        let _ = write!(hex, "{byte:02x}");
    }
    hex
}

/// Canonical path a new snapshot is written to: `<trash>/<sha-256(uid)>.toml`.
fn record_path(db_path: &Path, uid: &str) -> PathBuf {
    trash_dir(db_path).join(format!("{}.toml", snapshot_stem(uid)))
}

/// Legacy snapshot path, `<trash>/<uid>.toml`, used only to read snapshots
/// written before names were hashed. Returns `None` when the uid is not a plain
/// path-safe token, so a crafted uid can never make us touch a path outside the
/// trash directory.
fn legacy_record_path(db_path: &Path, uid: &str) -> Option<PathBuf> {
    if !is_legacy_safe_uid(uid) {
        return None;
    }
    Some(trash_dir(db_path).join(format!("{uid}.toml")))
}

/// Whether `uid` is a plain token that is safe to use verbatim as a file name.
/// This is the rule the pre-rework code applied to every uid; it now only gates
/// the read-only legacy-path fallback.
fn is_legacy_safe_uid(uid: &str) -> bool {
    !uid.is_empty()
        && uid.len() <= 64
        && uid
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_')
}

/// Locate an existing snapshot for `uid`, preferring the current hashed name and
/// falling back to a legacy `<uid>.toml` when one is present.
fn find_record_path(db_path: &Path, uid: &str) -> Option<PathBuf> {
    let hashed = record_path(db_path, uid);
    if hashed.is_file() {
        return Some(hashed);
    }
    if let Some(legacy) = legacy_record_path(db_path, uid) {
        if legacy.is_file() {
            return Some(legacy);
        }
    }
    None
}

/* -------------------------------------------------------------------------- */
/* Delete                                                                      */
/* -------------------------------------------------------------------------- */

/// Move `id` and its whole active subtree into the trash.
///
/// Writes `<vault>/.znotes/trash/<sha-256(uid)>.toml` with the original path,
/// the original parent/sort and a snapshot of every node and block, then marks
/// the subtree rows `deleted = 1` inside one transaction. Returns the trash
/// entry (it is also what [`list_trash`] later reports).
///
/// The uid is never used as a path component, so any imported uid — including
/// values with `..`, Unicode or an excessive length — is stored safely inside
/// the trash directory and can still be restored by uid.
pub fn trash_node(
    conn: &Connection,
    db_path: impl AsRef<Path>,
    id: i64,
) -> TrashResult<TrashEntry> {
    let db_path = db_path.as_ref();
    let root = db::get_node(conn, id)?.ok_or_else(|| TrashError::NotFound(format!("node {id}")))?;
    if root.deleted {
        return Err(TrashError::Invalid(format!(
            "node {id} is already in the trash"
        )));
    }

    let nodes = active_subtree(conn, id)?;
    let by_id: HashMap<i64, String> = nodes
        .iter()
        .map(|node| (node.id, node.uid.clone()))
        .collect();
    let mut blocks = Vec::new();
    for node in &nodes {
        for block in block::blocks_for_node(conn, node.id)? {
            blocks.push(TrashBlock::from_block(&block, &node.uid));
        }
    }

    let record = TrashRecord {
        version: RECORD_VERSION,
        uid: root.uid.clone(),
        node_id: root.id,
        title: root.title.clone(),
        node_type: root.node_type.clone(),
        original_parent_id: root.parent_id,
        original_sort: root.sort,
        original_path: original_path(conn, id)?,
        deleted_at: now_iso(conn)?,
        nodes: nodes
            .iter()
            .map(|node| TrashNode::from_node(node, &by_id))
            .collect(),
        blocks,
    };

    // The file name is a hash of the uid, so even an imported hostile uid such
    // as `../../config` can only ever land inside the trash directory.
    std::fs::create_dir_all(trash_dir(db_path))?;
    let path = record_path(db_path, &record.uid);
    let text = toml::to_string_pretty(&record).map_err(|error| {
        TrashError::Record(format!("failed to encode `{}`: {error}", record.uid))
    })?;
    crate::atomic::write_atomic(&path, text.as_bytes())?;

    // If marking the rows deleted fails, the snapshot must not linger: an
    // orphan file would show up in `list_trash` as an unrestorable entry.
    let mark_deleted = (|| -> TrashResult<()> {
        let tx = conn.unchecked_transaction()?;
        {
            let mut stmt =
                tx.prepare("UPDATE nodes SET deleted = 1 WHERE id = ?1 AND deleted = 0")?;
            for node in &nodes {
                stmt.execute([node.id])?;
            }
        }
        tx.commit()?;
        Ok(())
    })();
    if let Err(error) = mark_deleted {
        let _ = std::fs::remove_file(&path);
        return Err(error);
    }

    Ok(TrashEntry::from(&record))
}

/// List all snapshots, newest first. A missing trash directory is empty, and
/// unreadable snapshot files are skipped so one corrupt record cannot hide the
/// rest of the trash.
pub fn list_trash(db_path: impl AsRef<Path>) -> TrashResult<Vec<TrashEntry>> {
    let dir = trash_dir(db_path);
    let read = match std::fs::read_dir(&dir) {
        Ok(read) => read,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(error) => return Err(error.into()),
    };

    let mut entries = Vec::new();
    for item in read {
        let path = item?.path();
        if path.extension().and_then(|ext| ext.to_str()) != Some("toml") {
            continue;
        }
        let Ok(text) = std::fs::read_to_string(&path) else {
            continue;
        };
        let Ok(record) = toml::from_str::<TrashRecord>(&text) else {
            continue;
        };
        entries.push(TrashEntry::from(&record));
    }
    entries.sort_by(|a, b| {
        b.deleted_at
            .cmp(&a.deleted_at)
            .then_with(|| a.uid.cmp(&b.uid))
    });
    Ok(entries)
}

/* -------------------------------------------------------------------------- */
/* Restore                                                                     */
/* -------------------------------------------------------------------------- */

/// Restore a trashed item by its `uid`.
///
/// The node is re-attached under its original parent (or at the root when that
/// parent is gone or still trashed) and its rows — plus every descendant row
/// listed in the snapshot — are un-deleted. A title already used by an active
/// sibling gets a ` (n)` suffix. The snapshot file is removed only after the
/// database transaction commits, so a failed restore never loses the record.
pub fn restore_node(conn: &Connection, db_path: impl AsRef<Path>, uid: &str) -> TrashResult<Node> {
    let db_path = db_path.as_ref();
    let (record, snapshot_path) = load_record(db_path, uid)?;
    if record.version != RECORD_VERSION {
        return Err(TrashError::Record(format!(
            "unsupported trash record version {}",
            record.version
        )));
    }

    let node = match db::get_node(conn, record.node_id)? {
        Some(node) if node.uid == record.uid => node,
        _ => get_node_by_uid(conn, &record.uid)?.ok_or_else(|| {
            TrashError::Record(format!(
                "trash entry `{uid}` has no matching node row (was it purged?)"
            ))
        })?,
    };

    let mut parent = match record.original_parent_id {
        Some(parent_id) if parent_id != node.id => match db::get_node(conn, parent_id)? {
            Some(parent) if !parent.deleted && parent.node_type == "folder" => Some(parent_id),
            _ => None,
        },
        _ => None,
    };
    // Notes cannot live at the root: a restored note whose original parent is
    // gone (or was the legacy root) lands in the default folder instead.
    if parent.is_none() && node.node_type == "note" {
        parent = Some(crate::default_folder::ensure_default_folder(conn)?.id);
    }
    let title = unique_title(conn, parent, &record.title, node.id)?;

    let tx = conn.unchecked_transaction()?;
    tx.execute(
        "UPDATE nodes SET parent_id = ?1, title = ?2, deleted = 0 WHERE id = ?3",
        params![parent, title, node.id],
    )?;
    {
        let mut stmt = tx.prepare("UPDATE nodes SET deleted = 0 WHERE uid = ?1")?;
        for snapshot in &record.nodes {
            stmt.execute([&snapshot.uid])?;
        }
    }
    tx.commit()?;

    // Remove the file we actually read (hashed, or a legacy `<uid>.toml`), so a
    // restored legacy snapshot does not keep showing up in `list_trash`.
    match std::fs::remove_file(&snapshot_path) {
        Ok(()) => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => return Err(error.into()),
    }

    db::get_node(conn, node.id)?.ok_or_else(|| TrashError::NotFound(format!("node {}", node.id)))
}

/// Fetch one snapshot by id, returning the record together with the path it was
/// read from (hashed, or a legacy `<uid>.toml`) so callers can remove exactly
/// that file.
fn load_record(db_path: &Path, uid: &str) -> TrashResult<(TrashRecord, PathBuf)> {
    let path = find_record_path(db_path, uid)
        .ok_or_else(|| TrashError::NotFound(format!("trash entry {uid}")))?;
    let text = std::fs::read_to_string(&path)?;
    let record = toml::from_str(&text)
        .map_err(|error| TrashError::Record(format!("{}: {error}", path.display())))?;
    Ok((record, path))
}

/* -------------------------------------------------------------------------- */
/* Retention                                                                   */
/* -------------------------------------------------------------------------- */

/// Run the 30-day retention sweep; the command layer calls this on startup.
pub fn cleanup_expired(conn: &Connection, db_path: impl AsRef<Path>) -> TrashResult<PurgeReport> {
    purge_expired(conn, db_path, RETENTION_DAYS)
}

/// Purge snapshots whose `deleted_at` is older than `retention_days`, using
/// SQLite's clock as "now".
pub fn purge_expired(
    conn: &Connection,
    db_path: impl AsRef<Path>,
    retention_days: i64,
) -> TrashResult<PurgeReport> {
    let now = now_iso(conn)?;
    purge_expired_at(conn, db_path, retention_days, &now)
}

/// Permanently delete one trashed item by its `uid`, regardless of how long
/// it has been in the trash (manual "永久删除" in the trash UI).
///
/// The snapshot is located through the same hashed / legacy path lookup the
/// restore uses. When the matching node row still exists and is soft-deleted,
/// the row (and its subtree via the foreign-key cascade) is physically removed
/// with [`crate::tree::hard_delete_node`]; the snapshot file is then deleted.
/// A missing snapshot is a [`TrashError::NotFound`] so a stale row cannot look
/// like a successful purge; an empty uid is [`TrashError::Invalid`].
pub fn purge_entry(conn: &Connection, db_path: impl AsRef<Path>, uid: &str) -> TrashResult<PurgeReport> {
    let db_path = db_path.as_ref();
    if uid.trim().is_empty() {
        return Err(TrashError::Invalid("trash uid must not be empty".into()));
    }
    let (record, snapshot_path) = load_record(db_path, uid)?;

    let node = match db::get_node(conn, record.node_id)? {
        Some(node) if node.uid == record.uid => Some(node),
        _ => get_node_by_uid(conn, &record.uid)?,
    };
    if let Some(node) = node {
        if node.deleted {
            // Purging is the one place that physically removes rows (and
            // cascades the subtree's blocks) before the retention window.
            crate::tree::hard_delete_node(conn, node.id)?;
        }
    }
    match std::fs::remove_file(&snapshot_path) {
        Ok(()) => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => return Err(error.into()),
    }
    Ok(PurgeReport {
        scanned: 1,
        purged: 1,
    })
}

/// Purge snapshots older than `retention_days` relative to an explicit UTC
/// timestamp (ISO-8601, the same format the records store).
///
/// Exposed so tests can simulate elapsed time without touching the clock.
pub fn purge_expired_at(
    conn: &Connection,
    db_path: impl AsRef<Path>,
    retention_days: i64,
    now: &str,
) -> TrashResult<PurgeReport> {
    if retention_days <= 0 {
        return Err(TrashError::Invalid(
            "retention days must be greater than 0".into(),
        ));
    }
    let db_path = db_path.as_ref();
    let cutoff: String = conn.query_row(
        "SELECT strftime('%Y-%m-%dT%H:%M:%fZ', ?1, ?2)",
        params![now, format!("-{retention_days} days")],
        |row| row.get(0),
    )?;

    let dir = trash_dir(db_path);
    let read = match std::fs::read_dir(&dir) {
        Ok(read) => read,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Ok(PurgeReport::default())
        }
        Err(error) => return Err(error.into()),
    };

    let mut report = PurgeReport::default();
    for item in read {
        let path = item?.path();
        if path.extension().and_then(|ext| ext.to_str()) != Some("toml") {
            continue;
        }
        report.scanned += 1;
        let Ok(text) = std::fs::read_to_string(&path) else {
            continue;
        };
        let Ok(record) = toml::from_str::<TrashRecord>(&text) else {
            continue;
        };
        // ISO-8601 UTC strings share one fixed width, so lexicographic order
        // is chronological order.
        if record.deleted_at > cutoff {
            continue;
        }

        if let Some(node) = get_node_by_uid(conn, &record.uid)? {
            if node.deleted {
                // The user-facing delete is a soft delete; purging is the one
                // place that physically removes the rows (and cascades the
                // subtree's blocks).
                crate::tree::hard_delete_node(conn, node.id)?;
            }
        }
        match std::fs::remove_file(&path) {
            Ok(()) => report.purged += 1,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => report.purged += 1,
            Err(error) => return Err(error.into()),
        }
    }
    Ok(report)
}

/* -------------------------------------------------------------------------- */
/* Helpers                                                                     */
/* -------------------------------------------------------------------------- */

impl TrashNode {
    fn from_node(node: &Node, by_id: &HashMap<i64, String>) -> Self {
        Self {
            uid: node.uid.clone(),
            node_type: node.node_type.clone(),
            title: node.title.clone(),
            parent_uid: node
                .parent_id
                .and_then(|parent_id| by_id.get(&parent_id).cloned()),
            sort: node.sort,
            icon: node.icon.clone(),
        }
    }
}

impl TrashBlock {
    fn from_block(block: &Block, node_uid: &str) -> Self {
        Self {
            uid: block.uid.clone(),
            node_uid: node_uid.to_string(),
            block_type: block.block_type.clone(),
            sort: block.sort,
            content: block.content.clone(),
            props: block.props.clone(),
        }
    }
}

/// All not-yet-deleted rows in the subtree rooted at `id` (depth-first order is
/// not needed for the snapshot, so rows are ordered by id).
fn active_subtree(conn: &Connection, id: i64) -> TrashResult<Vec<Node>> {
    let sql = format!(
        "WITH RECURSIVE subtree(id) AS (
             SELECT id FROM nodes WHERE id = ?1 AND deleted = 0
             UNION ALL
             SELECT child.id FROM nodes child
             JOIN subtree parent ON child.parent_id = parent.id
             WHERE child.deleted = 0
         )
         SELECT {} FROM nodes WHERE id IN (SELECT id FROM subtree) ORDER BY id",
        Node::COLUMNS
    );
    let mut stmt = conn.prepare(&sql)?;
    let rows = stmt.query_map([id], Node::from_row)?;
    Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
}

/// Breadcrumb of titles from the root down to `id`, joined with `" / "`.
fn original_path(conn: &Connection, id: i64) -> TrashResult<String> {
    let mut titles = Vec::new();
    let mut current = Some(id);
    while let Some(node_id) = current {
        let (title, parent_id): (String, Option<i64>) = conn.query_row(
            "SELECT title, parent_id FROM nodes WHERE id = ?1",
            [node_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )?;
        titles.push(title);
        current = parent_id;
    }
    titles.reverse();
    Ok(titles.join(" / "))
}

fn now_iso(conn: &Connection) -> TrashResult<String> {
    Ok(
        conn.query_row("SELECT strftime('%Y-%m-%dT%H:%M:%fZ', 'now')", [], |row| {
            row.get(0)
        })?,
    )
}

fn get_node_by_uid(conn: &Connection, uid: &str) -> TrashResult<Option<Node>> {
    Ok(conn
        .query_row(
            &format!("SELECT {} FROM nodes WHERE uid = ?1", Node::COLUMNS),
            [uid],
            Node::from_row,
        )
        .optional()?)
}

/// The first free sibling title: the original one, else `"title (1)"`, `"title
/// (2)"`, ….
fn unique_title(
    conn: &Connection,
    parent: Option<i64>,
    base: &str,
    exclude: i64,
) -> TrashResult<String> {
    if !title_taken(conn, parent, base, exclude)? {
        return Ok(base.to_string());
    }
    for suffix in 1..=10_000 {
        let candidate = format!("{base} ({suffix})");
        if !title_taken(conn, parent, &candidate, exclude)? {
            return Ok(candidate);
        }
    }
    Err(TrashError::Invalid(format!(
        "cannot find a free title for `{base}`"
    )))
}

fn title_taken(
    conn: &Connection,
    parent: Option<i64>,
    title: &str,
    exclude: i64,
) -> TrashResult<bool> {
    let count: i64 = conn.query_row(
        "SELECT COUNT(*) FROM nodes \
         WHERE parent_id IS ?1 AND deleted = 0 AND title = ?2 AND id != ?3",
        params![parent, title, exclude],
        |row| row.get(0),
    )?;
    Ok(count > 0)
}
