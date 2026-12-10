//! Soft delete, restore and 30-day retention for the page tree (N21).
//!
//! Deleting a node does **not** destroy its content. [`trash_node`] writes a
//! snapshot of the whole subtree (nodes + blocks + the original tree path) to
//! `<vault>/.znotes/trash/<uid>.toml`, then marks the rows `deleted = 1` so
//! the tree and note list stop showing them while every block, attribute and
//! relation row stays in place. That makes a restore byte-exact: [`restore_node`]
//! only flips the rows back and re-attaches the node under its original parent.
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

/// The snapshot stored in `<vault>/.znotes/trash/<uid>.toml`.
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

fn record_path(db_path: &Path, uid: &str) -> PathBuf {
    trash_dir(db_path).join(format!("{uid}.toml"))
}

/// Reject ids that could escape the trash directory when used in a file name.
fn validate_uid(uid: &str) -> TrashResult<()> {
    let valid = !uid.is_empty()
        && uid.len() <= 64
        && uid
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_');
    if valid {
        Ok(())
    } else {
        Err(TrashError::Invalid(format!("invalid trash id `{uid}`")))
    }
}

/* -------------------------------------------------------------------------- */
/* Delete                                                                      */
/* -------------------------------------------------------------------------- */

/// Move `id` and its whole active subtree into the trash.
///
/// Writes `<vault>/.znotes/trash/<uid>.toml` with the original path, the
/// original parent/sort and a snapshot of every node and block, then marks the
/// subtree rows `deleted = 1` inside one transaction. Returns the trash entry
/// (it is also what [`list_trash`] later reports).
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

    let dir = trash_dir(db_path);
    std::fs::create_dir_all(&dir)?;
    let path = dir.join(format!("{}.toml", record.uid));
    let text = toml::to_string_pretty(&record).map_err(|error| {
        TrashError::Record(format!("failed to encode `{}`: {error}", record.uid))
    })?;
    crate::atomic::write_atomic(&path, text.as_bytes())?;

    let tx = conn.unchecked_transaction()?;
    {
        let mut stmt = tx.prepare("UPDATE nodes SET deleted = 1 WHERE id = ?1 AND deleted = 0")?;
        for node in &nodes {
            stmt.execute([node.id])?;
        }
    }
    tx.commit()?;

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
    let record = load_record(db_path, uid)?;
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

    let parent = match record.original_parent_id {
        Some(parent_id) if parent_id != node.id => match db::get_node(conn, parent_id)? {
            Some(parent) if !parent.deleted => Some(parent_id),
            _ => None,
        },
        _ => None,
    };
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

    match std::fs::remove_file(record_path(db_path, uid)) {
        Ok(()) => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => return Err(error.into()),
    }

    db::get_node(conn, node.id)?.ok_or_else(|| TrashError::NotFound(format!("node {}", node.id)))
}

/// Fetch one snapshot by id.
fn load_record(db_path: &Path, uid: &str) -> TrashResult<TrashRecord> {
    validate_uid(uid)?;
    let path = record_path(db_path, uid);
    let text = match std::fs::read_to_string(&path) {
        Ok(text) => text,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Err(TrashError::NotFound(format!("trash entry {uid}")));
        }
        Err(error) => return Err(error.into()),
    };
    toml::from_str(&text)
        .map_err(|error| TrashError::Record(format!("{}: {error}", path.display())))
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
                conn.execute("DELETE FROM nodes WHERE id = ?1", [node.id])?;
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
