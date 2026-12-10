//! Block-tree accessors and the whole-note replacement used by note saves.
//!
//! The `get_*`, `blocks_for_node` and `child_blocks` helpers only read rows;
//! creating, editing and reordering blocks otherwise belongs to the service
//! layer (`crate::note`). Block ids are rowids for joins; `uid` is the stable
//! reference used by links and exports.
//!
//! [`replace_blocks`] is the one write primitive here: a note save replaces the
//! entire block set, so the service layer hands over the desired rows and this
//! module performs the delete/insert while preserving stable `uid`s.

use std::collections::HashMap;

use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use thiserror::Error;

use super::schema::Block;
use super::DbError;

/// One block the caller wants stored by [`replace_blocks`].
///
/// `parent_block_id` refers to the *stored* row (the ids the caller last read
/// from [`blocks_for_node`]); [`replace_blocks`] maps it onto the newly inserted
/// row, so a caller never has to know the ids the save is about to allocate.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BlockInput {
    /// Existing stable uid to keep (links and exports reference it). `None`
    /// allocates a fresh uid.
    pub uid: Option<String>,
    /// Rowid of the parent block in the stored note, or `None` for top level.
    pub parent_block_id: Option<i64>,
    /// Block kind (`paragraph`, `heading`, `code`, …).
    pub block_type: String,
    /// Position among siblings (the document order the note is read back in).
    pub sort: i64,
    pub content: String,
    /// JSON object of block-specific properties (`{}` when empty).
    pub props: String,
}

impl BlockInput {
    /// A top-level block with an explicit uid, sort, content and default props.
    pub fn new(
        uid: Option<String>,
        block_type: impl Into<String>,
        sort: i64,
        content: impl Into<String>,
    ) -> Self {
        Self {
            uid,
            parent_block_id: None,
            block_type: block_type.into(),
            sort,
            content: content.into(),
            props: "{}".to_string(),
        }
    }
}

/// Errors raised while replacing a note's block set.
#[derive(Debug, Error)]
pub enum SaveBlocksError {
    /// The caller's block tree cannot be stored (a parent outside the note, or
    /// a duplicate uid).
    #[error("invalid block tree: {0}")]
    Invalid(String),
    /// Underlying SQLite failure.
    #[error("sqlite error: {0}")]
    Sqlite(#[from] rusqlite::Error),
}

const SELECT_BLOCK: &str = "SELECT id, uid, node_id, parent_block_id, type, sort, content, \
     props, created_at, updated_at FROM blocks";

/// Fetch one block by primary key.
pub fn get_block(conn: &Connection, id: i64) -> Result<Option<Block>, DbError> {
    Ok(conn
        .query_row(
            &format!("{SELECT_BLOCK} WHERE id = ?1"),
            [id],
            Block::from_row,
        )
        .optional()?)
}

/// Fetch one block by its stable `uid`.
pub fn get_block_by_uid(conn: &Connection, uid: &str) -> Result<Option<Block>, DbError> {
    Ok(conn
        .query_row(
            &format!("{SELECT_BLOCK} WHERE uid = ?1"),
            [uid],
            Block::from_row,
        )
        .optional()?)
}

/// All blocks of a node in document order.
pub fn blocks_for_node(conn: &Connection, node_id: i64) -> Result<Vec<Block>, DbError> {
    let mut stmt = conn.prepare(&format!(
        "{SELECT_BLOCK} WHERE node_id = ?1 ORDER BY parent_block_id, sort, id"
    ))?;
    let rows = stmt.query_map([node_id], Block::from_row)?;
    Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
}

/// Direct children of `parent_block_id` (`NULL` for top-level blocks), ordered
/// by sort position then id.
pub fn child_blocks(
    conn: &Connection,
    parent_block_id: Option<i64>,
) -> Result<Vec<Block>, DbError> {
    let mut stmt = conn.prepare(&format!(
        "{SELECT_BLOCK} WHERE parent_block_id IS ?1 ORDER BY sort, id"
    ))?;
    let rows = stmt.query_map([parent_block_id], Block::from_row)?;
    Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
}

/// Replace every block of `node_id` with `blocks`, in array order.
///
/// The caller owns the transaction: pass a [`rusqlite::Transaction`] so a
/// failure (or a crash between the two passes) cannot leave a note with half a
/// body. This function only deletes and inserts rows.
///
/// Semantics:
///
/// * An input `uid` is reused verbatim, so wiki links and exports that refer to
///   a block keep resolving; a `None` uid gets a fresh one.
/// * An input `parent_block_id` is resolved against the blocks *stored before*
///   this call and rewritten to the corresponding new rowid. A parent outside
///   the note (or one the caller dropped) is [`SaveBlocksError::Invalid`].
/// * A `uid` already owned by a *different* note is [`SaveBlocksError::Invalid`]
///   (the schema's global uid uniqueness would otherwise surface as a raw SQLite
///   error), and a parent chain that loops (a block is its own ancestor) is
///   rejected the same way.
/// * `sort`, `type`, `content` and `props` are stored exactly as given; the
///   read-back order is `(parent_block_id, sort, id)`, so respecting the input
///   `sort` is what keeps the document order stable.
pub fn replace_blocks(
    conn: &Connection,
    node_id: i64,
    blocks: &[BlockInput],
) -> Result<(), SaveBlocksError> {
    // Remember the stored ids before deleting so a caller's `parent_block_id`
    // (an id from the previous read) can be mapped through the stable uid.
    let mut old_id_to_uid: HashMap<i64, String> = HashMap::new();
    {
        let mut stmt = conn.prepare("SELECT id, uid FROM blocks WHERE node_id = ?1")?;
        let rows = stmt.query_map([node_id], |row| {
            Ok((row.get::<_, i64>(0)?, row.get::<_, String>(1)?))
        })?;
        for row in rows {
            let (id, uid) = row?;
            old_id_to_uid.insert(id, uid);
        }
    }

    conn.execute("DELETE FROM blocks WHERE node_id = ?1", [node_id])?;

    let mut new_id_by_uid: HashMap<String, i64> = HashMap::new();
    let mut new_ids = Vec::with_capacity(blocks.len());
    for input in blocks {
        let uid = input.uid.clone().unwrap_or_else(super::new_uid);
        if new_id_by_uid.contains_key(&uid) {
            return Err(SaveBlocksError::Invalid(format!(
                "duplicate block uid `{uid}`"
            )));
        }
        // This note's own rows were deleted above, so any remaining row with
        // this uid belongs to another note: report it as invalid input rather
        // than letting the UNIQUE constraint fail as an internal SQLite error.
        if input.uid.is_some() {
            let owner: Option<i64> = conn
                .query_row("SELECT node_id FROM blocks WHERE uid = ?1", [&uid], |row| {
                    row.get(0)
                })
                .optional()?;
            if let Some(owner) = owner {
                return Err(SaveBlocksError::Invalid(format!(
                    "block uid `{uid}` already belongs to note {owner}"
                )));
            }
        }
        conn.execute(
            "INSERT INTO blocks (uid, node_id, parent_block_id, type, sort, content, props) \
             VALUES (?1, ?2, NULL, ?3, ?4, ?5, ?6)",
            params![
                uid,
                node_id,
                input.block_type,
                input.sort,
                input.content,
                input.props
            ],
        )?;
        let id = conn.last_insert_rowid();
        new_id_by_uid.insert(uid, id);
        new_ids.push(id);
    }

    // Second pass: children may precede their parent in the input array, so the
    // tree is linked once every new row exists.
    let mut parent_of: HashMap<i64, i64> = HashMap::new();
    for (index, input) in blocks.iter().enumerate() {
        let Some(parent_old_id) = input.parent_block_id else {
            continue;
        };
        let Some(parent_uid) = old_id_to_uid.get(&parent_old_id) else {
            return Err(SaveBlocksError::Invalid(format!(
                "parent block {parent_old_id} is not part of note {node_id}"
            )));
        };
        let Some(&parent_new_id) = new_id_by_uid.get(parent_uid) else {
            return Err(SaveBlocksError::Invalid(format!(
                "parent block {parent_old_id} is not kept by this save"
            )));
        };
        conn.execute(
            "UPDATE blocks SET parent_block_id = ?1 WHERE id = ?2",
            params![parent_new_id, new_ids[index]],
        )?;
        parent_of.insert(new_ids[index], parent_new_id);
    }

    // Reject a parent relation that loops (self-parent or a longer cycle).
    // Each block has at most one parent, so a chain that takes more steps than
    // there are blocks can only repeat a node.
    for &start in &new_ids {
        let mut current = start;
        let mut steps = 0usize;
        while let Some(&parent) = parent_of.get(&current) {
            steps += 1;
            if steps > new_ids.len() {
                return Err(SaveBlocksError::Invalid(
                    "block parent chain contains a cycle".to_string(),
                ));
            }
            current = parent;
        }
    }

    Ok(())
}
