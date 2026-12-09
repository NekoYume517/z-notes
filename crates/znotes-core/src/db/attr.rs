//! Schema-level read accessors for attributes and saved views.
//!
//! Attribute definitions and view definitions are vault-global metadata. This
//! module exposes lookups only; assignment and mutation are service-layer
//! concerns (N8).

use rusqlite::{Connection, OptionalExtension};

use super::schema::{Attribute, NodeAttrValue, View};
use super::DbError;

const SELECT_ATTRIBUTE: &str = "SELECT id, uid, name, type, options, created_at FROM attributes";
const SELECT_VIEW: &str =
    "SELECT id, uid, name, type, \"filter\", \"sort\", group_by, created_at, updated_at FROM views";

/// Fetch an attribute definition by primary key.
pub fn get_attribute(conn: &Connection, id: i64) -> Result<Option<Attribute>, DbError> {
    Ok(conn
        .query_row(
            &format!("{SELECT_ATTRIBUTE} WHERE id = ?1"),
            [id],
            Attribute::from_row,
        )
        .optional()?)
}

/// Fetch an attribute definition by its unique name.
pub fn get_attribute_by_name(conn: &Connection, name: &str) -> Result<Option<Attribute>, DbError> {
    Ok(conn
        .query_row(
            &format!("{SELECT_ATTRIBUTE} WHERE name = ?1"),
            [name],
            Attribute::from_row,
        )
        .optional()?)
}

/// List every attribute definition, ordered by name.
pub fn list_attributes(conn: &Connection) -> Result<Vec<Attribute>, DbError> {
    let mut stmt = conn.prepare(&format!("{SELECT_ATTRIBUTE} ORDER BY name"))?;
    let rows = stmt.query_map([], Attribute::from_row)?;
    Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
}

/// All attribute values assigned to a node, ordered by attribute id.
pub fn attribute_values(conn: &Connection, node_id: i64) -> Result<Vec<NodeAttrValue>, DbError> {
    let mut stmt = conn.prepare(
        "SELECT id, node_id, attribute_id, value FROM node_attr_values \
         WHERE node_id = ?1 ORDER BY attribute_id",
    )?;
    let rows = stmt.query_map([node_id], NodeAttrValue::from_row)?;
    Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
}

/// Fetch a saved view by primary key.
pub fn get_view(conn: &Connection, id: i64) -> Result<Option<View>, DbError> {
    Ok(conn
        .query_row(
            &format!("{SELECT_VIEW} WHERE id = ?1"),
            [id],
            View::from_row,
        )
        .optional()?)
}

/// List all saved views, ordered by id (creation order).
pub fn list_views(conn: &Connection) -> Result<Vec<View>, DbError> {
    let mut stmt = conn.prepare(&format!("{SELECT_VIEW} ORDER BY id"))?;
    let rows = stmt.query_map([], View::from_row)?;
    Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
}
