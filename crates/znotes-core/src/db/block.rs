//! Schema-level read accessors for the block tree.
//!
//! These functions only read rows; creating, editing and reordering blocks is
//! the service layer's job (N8). Block ids are rowids for joins; `uid` is the
//! stable reference used by links and exports.

use rusqlite::{Connection, OptionalExtension};

use super::schema::Block;
use super::DbError;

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
