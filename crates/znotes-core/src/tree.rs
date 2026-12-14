//! Database-backed page tree (N8).
//!
//! The tree lives entirely in the SQLite `nodes` table: `parent_id` is a
//! self-reference, so arbitrarily deep nesting is possible without mapping the
//! vault to on-disk directories. This module is the service layer N10 reserved
//! for N8 — it adds create / rename / move / reorder / delete on top of the
//! schema-level read helpers in [`crate::db`].
//!
//! Deleting a node is a **soft** delete: [`delete_node`] hands the subtree to
//! [`crate::trash::trash_node`], which snapshots it under
//! `<vault>/.znotes/trash` and marks the rows `deleted = 1`. Nothing is lost,
//! so the trash UI can restore the item with [`crate::trash::restore_node`].
//! The only hard `DELETE` left is [`hard_delete_node`], reserved for the
//! retention sweep; the `ON DELETE CASCADE` foreign key then removes the whole
//! subtree (descendant nodes, their blocks, attributes, attachments, links and
//! relations) in a single statement.
//!
//! Everything here is Tauri-free: callers pass a plain [`rusqlite::Connection`]
//! opened through [`crate::db::open_db`].

use std::collections::HashMap;
use std::path::Path;

use rusqlite::{params, Connection, OptionalExtension};
use thiserror::Error;

use crate::db::{self, DbError, Node};
use crate::trash::{self, TrashError};

/// Errors produced by tree (and note) operations.
///
/// [`TreeError::Invalid`] means the caller supplied something the contract does
/// not allow (an empty title, moving a node into its own subtree, …); the
/// command layer maps it to `INVALID_QUERY`. [`TreeError::NotFound`] maps to
/// `NOT_FOUND`; everything else wraps the database layer.
#[derive(Debug, Error)]
pub enum TreeError {
    /// Invalid user input.
    #[error("invalid input: {0}")]
    Invalid(String),
    /// A requested row does not exist.
    #[error("{0} not found")]
    NotFound(String),
    /// Underlying SQLite failure (from a raw `rusqlite` call).
    #[error("sqlite error: {0}")]
    Sqlite(#[from] rusqlite::Error),
    /// Underlying database failure.
    #[error(transparent)]
    Db(#[from] DbError),
    /// A soft delete (trash write / row update) failed.
    #[error(transparent)]
    Trash(#[from] TrashError),
}

/// Convenience alias for results produced by this module.
pub type TreeResult<T> = Result<T, TreeError>;

/// One node in a flattened, depth-first tree listing.
///
/// `depth` is the nesting level (`0` for a root) so a frontend can render
/// indentation without rebuilding the hierarchy itself. Entries are ordered
/// depth-first, siblings by `(sort, id)`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TreeEntry {
    pub node: Node,
    pub depth: i32,
}

const NODE_COLUMNS: &str =
    "id, uid, parent_id, type, title, icon, sort, created_at, updated_at, deleted";

/// Fetch one node by id, or [`TreeError::NotFound`] when it is missing or
/// soft-deleted.
pub fn get_node(conn: &Connection, id: i64) -> TreeResult<Node> {
    match db::get_node(conn, id)? {
        Some(node) if !node.deleted => Ok(node),
        _ => Err(TreeError::NotFound(format!("node {id}"))),
    }
}

/// List the whole non-deleted tree depth-first, with each entry's depth.
///
/// Siblings are ordered by `(sort, id)`. Any node whose parent is missing from
/// the visible set is treated as a root so a stray row can never hide a subtree.
pub fn list_tree(conn: &Connection) -> TreeResult<Vec<TreeEntry>> {
    let mut stmt = conn.prepare(&format!(
        "SELECT {NODE_COLUMNS} FROM nodes WHERE deleted = 0 ORDER BY sort, id"
    ))?;
    let nodes = stmt
        .query_map([], Node::from_row)?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(flatten_nodes(nodes))
}

/// Pure helper: turn a flat, `(sort, id)`-ordered node list into a depth-first
/// listing with depths. Nodes whose parent is absent become roots.
fn flatten_nodes(nodes: Vec<Node>) -> Vec<TreeEntry> {
    let present: std::collections::HashSet<i64> = nodes.iter().map(|n| n.id).collect();
    let mut children: HashMap<Option<i64>, Vec<Node>> = HashMap::new();
    for node in nodes {
        let key = match node.parent_id {
            Some(parent) if present.contains(&parent) => Some(parent),
            _ => None,
        };
        children.entry(key).or_default().push(node);
    }

    let mut out = Vec::new();
    collect_children(&children, None, 0, &mut out);
    out
}

fn collect_children(
    children: &HashMap<Option<i64>, Vec<Node>>,
    parent: Option<i64>,
    depth: i32,
    out: &mut Vec<TreeEntry>,
) {
    if let Some(list) = children.get(&parent) {
        for node in list {
            let child_parent = Some(node.id);
            out.push(TreeEntry {
                node: node.clone(),
                depth,
            });
            collect_children(children, child_parent, depth + 1, out);
        }
    }
}

/// Older clients allowed a note to own children. Promote only those children
/// to the nearest live folder, keeping the original links for recovery.
/// This runs once per vault open, never during ordinary tree reads.
pub fn repair_note_parents(conn: &Connection) -> TreeResult<usize> {
    let tx = conn.unchecked_transaction()?;
    let legacy = {
        let mut stmt = tx.prepare(
            "SELECT n.id, n.uid, n.parent_id FROM nodes n JOIN nodes p ON p.id=n.parent_id
             WHERE n.deleted=0 AND p.type <> 'folder'",
        )?;
        let rows = stmt.query_map([], |row| {
            Ok((row.get::<_, i64>(0)?, row.get::<_, String>(1)?, row.get::<_, i64>(2)?))
        })?;
        rows.collect::<rusqlite::Result<Vec<_>>>()?
    };
    if !legacy.is_empty() {
        tx.execute_batch(
            "CREATE TABLE IF NOT EXISTS legacy_note_parents (
                uid TEXT PRIMARY KEY, original_parent_id INTEGER NOT NULL
            )",
        )?;
        for (id, uid, old) in &legacy {
            let mut seen = std::collections::HashSet::from([*id]);
            let mut parent = Some(*old);
            while let Some(candidate) = parent {
                if !seen.insert(candidate) {
                    parent = None;
                    break;
                }
                match db::get_node(&tx, candidate)? {
                    Some(n) if n.node_type == "folder" && !n.deleted => break,
                    Some(n) => parent = n.parent_id,
                    None => parent = None,
                }
            }
            tx.execute(
                "INSERT OR IGNORE INTO legacy_note_parents VALUES (?1, ?2)",
                params![uid, old],
            )?;
            tx.execute("UPDATE nodes SET parent_id=?1 WHERE id=?2", params![parent, id])?;
        }
    }
    tx.commit()?;
    Ok(legacy.len())
}

/// Notes are leaves, including when the caller bypasses the explorer.
pub(crate) fn require_folder(conn: &Connection, id: i64) -> TreeResult<()> {
    if get_node(conn, id)?.node_type != "folder" {
        return Err(TreeError::Invalid("parent must be a folder".into()));
    }
    Ok(())
}

/// Create a node under `parent_id` (`None` for a root) and return it.
///
/// The new node is appended after its existing siblings. An empty `node_type`
/// is rejected; a missing or deleted parent yields [`TreeError::NotFound`].
pub fn create_node(
    conn: &Connection,
    parent_id: Option<i64>,
    node_type: &str,
    title: &str,
) -> TreeResult<Node> {
    let node_type = node_type.trim();
    if node_type.is_empty() {
        return Err(TreeError::Invalid("node type must not be empty".into()));
    }
    if let Some(parent) = parent_id {
        require_folder(conn, parent)?;
    }
    let sort = next_sibling_sort(conn, parent_id)?;
    let uid = db::new_uid();
    conn.execute(
        "INSERT INTO nodes (uid, parent_id, type, title, sort) VALUES (?1, ?2, ?3, ?4, ?5)",
        params![uid, parent_id, node_type, title.trim(), sort],
    )?;
    let id = conn.last_insert_rowid();
    get_node(conn, id)
}

/// Rename a node, stamping `updated_at`. Returns the updated row.
pub fn rename_node(conn: &Connection, id: i64, title: &str) -> TreeResult<Node> {
    get_node(conn, id)?;
    conn.execute(
        "UPDATE nodes SET title = ?1, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') \
         WHERE id = ?2",
        params![title.trim(), id],
    )?;
    get_node(conn, id)
}

/// Validate an ISO-8601 UTC timestamp and normalise it to
/// `YYYY-MM-DDTHH:MM:SS.sssZ`.
///
/// Only `YYYY-MM-DDTHH:MM:SSZ` and `YYYY-MM-DDTHH:MM:SS.sssZ` are accepted:
/// UTC only (no numeric offsets), no other fractional widths, calendar dates
/// checked including leap years, and clock fields in range (no leap second).
/// The fixed-width millisecond form matches SQLite's
/// `strftime('%Y-%m-%dT%H:%M:%fZ', 'now')` default so `created_at` keeps
/// sorting chronologically as plain text.
fn normalize_created_at(input: &str) -> TreeResult<String> {
    let invalid = || TreeError::Invalid(format!("invalid created_at timestamp: {input}"));
    if !input.is_ascii() {
        return Err(invalid());
    }
    let bytes = input.as_bytes();
    let with_millis = match bytes.len() {
        20 => false,
        24 => true,
        _ => return Err(invalid()),
    };
    if bytes.last() != Some(&b'Z') {
        return Err(invalid());
    }
    for (pos, expected) in [(4, b'-'), (7, b'-'), (10, b'T'), (13, b':'), (16, b':')] {
        if bytes[pos] != expected {
            return Err(invalid());
        }
    }
    if with_millis && bytes[19] != b'.' {
        return Err(invalid());
    }
    let digits = |start: usize, end: usize| -> TreeResult<u32> {
        let slice = &input[start..end];
        if !slice.bytes().all(|byte| byte.is_ascii_digit()) {
            return Err(invalid());
        }
        slice.parse::<u32>().map_err(|_| invalid())
    };
    let year = digits(0, 4)?;
    let month = digits(5, 7)?;
    let day = digits(8, 10)?;
    let hour = digits(11, 13)?;
    let minute = digits(14, 16)?;
    let second = digits(17, 19)?;
    let millis = if with_millis { digits(20, 23)? } else { 0 };

    let leap = (year % 4 == 0 && year % 100 != 0) || year % 400 == 0;
    let days_in_month = match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 if leap => 29,
        2 => 28,
        _ => return Err(invalid()),
    };
    if year == 0 || day == 0 || day > days_in_month || hour > 23 || minute > 59 || second > 59 {
        return Err(invalid());
    }
    Ok(format!(
        "{year:04}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}.{millis:03}Z"
    ))
}

/// Set a node's creation time from a UTC ISO-8601 timestamp and return it.
///
/// Only `created_at` is updated. `updated_at` is deliberately left alone:
/// it tracks content and structure edits (saves, renames, moves) and is what
/// "最近更新" sorting keys on, so correcting the creation date of an untouched
/// note must not move it to the top of that list (or make sync treat it as a
/// freshly edited row). The timestamp is validated and normalised to
/// millisecond precision by [`normalize_created_at`]; malformed input yields
/// [`TreeError::Invalid`], and a missing / trashed node yields
/// [`TreeError::NotFound`].
pub fn set_node_created_at(
    conn: &Connection,
    id: i64,
    created_at: &str,
) -> TreeResult<Node> {
    get_node(conn, id)?;
    let normalized = normalize_created_at(created_at)?;
    conn.execute(
        "UPDATE nodes SET created_at = ?1 WHERE id = ?2",
        params![normalized, id],
    )?;
    get_node(conn, id)
}

/// Move a node under `new_parent_id` (`None` for the root), appending it after
/// the new siblings.
///
/// Rejects moving a node into itself or into one of its own descendants.
pub fn move_node(
    conn: &Connection,
    id: i64,
    new_parent_id: Option<i64>,
) -> TreeResult<Node> {
    let node = get_node(conn, id)?;
    if new_parent_id == Some(id) {
        return Err(TreeError::Invalid(
            "cannot move a node into itself".into(),
        ));
    }
    if let Some(parent) = new_parent_id {
        require_folder(conn, parent)?;
        if is_descendant(conn, id, parent)? {
            return Err(TreeError::Invalid(
                "cannot move a node into one of its own descendants".into(),
            ));
        }
    }
    // No-op when the parent is unchanged: keep the current sort position.
    let sort = if node.parent_id == new_parent_id {
        node.sort
    } else {
        next_sibling_sort(conn, new_parent_id)?
    };
    conn.execute(
        "UPDATE nodes SET parent_id = ?1, sort = ?2, \
         updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?3",
        params![new_parent_id, sort, id],
    )?;
    get_node(conn, id)
}

/// Set a node's sort position among its siblings, stamping `updated_at`.
pub fn reorder_node(conn: &Connection, id: i64, new_sort: i64) -> TreeResult<Node> {
    get_node(conn, id)?;
    conn.execute(
        "UPDATE nodes SET sort = ?1, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') \
         WHERE id = ?2",
        params![new_sort, id],
    )?;
    get_node(conn, id)
}

/// Move a node and its whole subtree into the trash. Returns `true` when the
/// node was moved there, `false` when it did not exist or was already trashed.
///
/// This is a soft delete: [`crate::trash::trash_node`] writes a snapshot of the
/// subtree to `<vault>/.znotes/trash` and marks the rows `deleted = 1`, so the
/// tree stops showing them while nothing is physically removed. `db_path` is
/// the index database the connection was opened from; the trash directory is
/// its `trash/` sibling.
pub fn delete_node(conn: &Connection, db_path: impl AsRef<Path>, id: i64) -> TreeResult<bool> {
    match db::get_node(conn, id)? {
        Some(node) if !node.deleted => {
            trash::trash_node(conn, db_path, id)?;
            Ok(true)
        }
        _ => Ok(false),
    }
}

/// Permanently delete a node and its whole subtree. Returns `true` if a row was
/// removed.
///
/// Reserved for the retention sweep ([`crate::trash::purge_expired`]); every
/// user-facing delete goes through [`delete_node`] and stays restorable. Relies
/// on `ON DELETE CASCADE`; the connection must have foreign keys enabled (as
/// [`crate::db::open_db`] does).
pub fn hard_delete_node(conn: &Connection, id: i64) -> TreeResult<bool> {
    let changed = conn.execute("DELETE FROM nodes WHERE id = ?1", [id])?;
    Ok(changed > 0)
}

/// The next `sort` value for a new child of `parent_id`.
fn next_sibling_sort(conn: &Connection, parent_id: Option<i64>) -> TreeResult<i64> {
    let next: i64 = conn.query_row(
        "SELECT COALESCE(MAX(sort), -1) + 1 FROM nodes WHERE parent_id IS ?1",
        [parent_id],
        |row| row.get(0),
    )?;
    Ok(next)
}

/// Whether `candidate_id` is `ancestor_id` or lives beneath it.
fn is_descendant(conn: &Connection, ancestor_id: i64, candidate_id: i64) -> TreeResult<bool> {
    let mut current = Some(candidate_id);
    while let Some(id) = current {
        if id == ancestor_id {
            return Ok(true);
        }
        current = conn
            .query_row("SELECT parent_id FROM nodes WHERE id = ?1", [id], |row| {
                row.get::<_, Option<i64>>(0)
            })
            .optional()?
            .flatten();
    }
    Ok(false)
}
