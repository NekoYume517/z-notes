//! Table definitions and the stable row types exposed to the rest of the app.
//!
//! [`SCHEMA_V1`] is migration 1's DDL. Every `CREATE` uses `IF NOT EXISTS` so a
//! re-run cannot fail even if a previous unversioned build left tables behind.
//! Timestamps are ISO-8601 UTC strings; JSON-shaped columns (`props`,
//! `options`, view filters/sorts/groups) are stored as text and validated by
//! the service layer (N8), not the schema.
//!
//! Full-text search is intentionally *not* implemented in N10. Migration 2 is
//! reserved for N11, which will add FTS5 mirror tables on top of the base
//! tables below, e.g.:
//!
//! ```sql
//! CREATE VIRTUAL TABLE blocks_fts USING fts5(
//!     content, content='blocks', content_rowid='id'
//! );
//! CREATE VIRTUAL TABLE nodes_fts USING fts5(
//!     title, content='nodes', content_rowid='id'
//! );
//! -- plus AFTER INSERT/UPDATE/DELETE sync triggers.
//! ```

use rusqlite::Row;
use serde::{Deserialize, Serialize};

/// The complete initial schema (migration version 1).
pub const SCHEMA_V1: &str = r#"
-- Nodes: the page/tree model. `parent_id` is a self-reference so deleting a
-- node cascades through the whole subtree.
CREATE TABLE IF NOT EXISTS nodes (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    uid         TEXT    NOT NULL UNIQUE,
    parent_id   INTEGER REFERENCES nodes(id) ON DELETE CASCADE,
    type        TEXT    NOT NULL,
    title       TEXT    NOT NULL DEFAULT '',
    icon        TEXT,
    sort        INTEGER NOT NULL DEFAULT 0,
    created_at  TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    updated_at  TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    deleted     INTEGER NOT NULL DEFAULT 0 CHECK (deleted IN (0, 1))
);
CREATE INDEX IF NOT EXISTS idx_nodes_parent ON nodes(parent_id);
CREATE INDEX IF NOT EXISTS idx_nodes_type ON nodes(type);

-- Blocks: the block-level document model. `uid` is stable across export and
-- import so links can reference a block without relying on a rowid.
CREATE TABLE IF NOT EXISTS blocks (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    uid             TEXT    NOT NULL UNIQUE,
    node_id         INTEGER NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
    parent_block_id INTEGER REFERENCES blocks(id) ON DELETE CASCADE,
    type            TEXT    NOT NULL,
    sort            INTEGER NOT NULL DEFAULT 0,
    content         TEXT    NOT NULL DEFAULT '',
    props           TEXT    NOT NULL DEFAULT '{}',
    created_at      TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    updated_at      TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX IF NOT EXISTS idx_blocks_node ON blocks(node_id);
CREATE INDEX IF NOT EXISTS idx_blocks_parent ON blocks(parent_block_id);

-- Attribute definitions are global to the vault.
CREATE TABLE IF NOT EXISTS attributes (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    uid        TEXT    NOT NULL UNIQUE,
    name       TEXT    NOT NULL UNIQUE,
    type       TEXT    NOT NULL,
    options    TEXT    NOT NULL DEFAULT '[]',
    created_at TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

-- Attribute values attach a definition to a node; one value per pair.
CREATE TABLE IF NOT EXISTS node_attr_values (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    node_id      INTEGER NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
    attribute_id INTEGER NOT NULL REFERENCES attributes(id) ON DELETE CASCADE,
    value        TEXT,
    UNIQUE (node_id, attribute_id)
);
CREATE INDEX IF NOT EXISTS idx_node_attr_values_attr ON node_attr_values(attribute_id);

-- Saved views. `filter`, `sort` and `group_by` hold JSON documents.
CREATE TABLE IF NOT EXISTS views (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    uid        TEXT    NOT NULL UNIQUE,
    name       TEXT    NOT NULL,
    type       TEXT    NOT NULL CHECK (type IN ('table', 'board', 'calendar', 'list')),
    "filter"   TEXT    NOT NULL DEFAULT '{}',
    "sort"     TEXT    NOT NULL DEFAULT '[]',
    group_by   TEXT    NOT NULL DEFAULT '{}',
    created_at TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    updated_at TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

-- Typed edges between nodes (e.g. "depends-on").
CREATE TABLE IF NOT EXISTS relations (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    uid          TEXT    NOT NULL UNIQUE,
    from_node_id INTEGER NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
    to_node_id   INTEGER NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
    type         TEXT    NOT NULL,
    created_at   TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    UNIQUE (from_node_id, to_node_id, type)
);
CREATE INDEX IF NOT EXISTS idx_relations_to ON relations(to_node_id);

-- Wiki links: `target` is the raw link text; `dst_node_id` is filled once the
-- target resolves and is nulled if that node disappears.
CREATE TABLE IF NOT EXISTS links (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    src_block_id INTEGER NOT NULL REFERENCES blocks(id) ON DELETE CASCADE,
    target       TEXT    NOT NULL,
    dst_node_id  INTEGER REFERENCES nodes(id) ON DELETE SET NULL,
    created_at   TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    UNIQUE (src_block_id, target)
);
CREATE INDEX IF NOT EXISTS idx_links_dst ON links(dst_node_id);

-- Attachment metadata; the bytes live on disk under the vault.
CREATE TABLE IF NOT EXISTS attachments (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    uid        TEXT    NOT NULL UNIQUE,
    node_id    INTEGER NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
    hash       TEXT    NOT NULL,
    mime       TEXT,
    size       INTEGER NOT NULL DEFAULT 0,
    path       TEXT    NOT NULL,
    created_at TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX IF NOT EXISTS idx_attachments_node ON attachments(node_id);
CREATE INDEX IF NOT EXISTS idx_attachments_hash ON attachments(hash);
"#;

/// A node in the page tree.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Node {
    pub id: i64,
    /// Stable identifier independent of the rowid.
    pub uid: String,
    pub parent_id: Option<i64>,
    /// Free-form node kind (`page`, `folder`, …); stored in the `type` column.
    pub node_type: String,
    pub title: String,
    pub icon: Option<String>,
    pub sort: i64,
    pub created_at: String,
    pub updated_at: String,
    pub deleted: bool,
}

impl Node {
    /// Column list matching [`Node::from_row`], for use in `SELECT` statements.
    pub const COLUMNS: &'static str =
        "id, uid, parent_id, type, title, icon, sort, created_at, updated_at, deleted";

    pub fn from_row(row: &Row<'_>) -> rusqlite::Result<Self> {
        Ok(Node {
            id: row.get("id")?,
            uid: row.get("uid")?,
            parent_id: row.get("parent_id")?,
            node_type: row.get("type")?,
            title: row.get("title")?,
            icon: row.get("icon")?,
            sort: row.get("sort")?,
            created_at: row.get("created_at")?,
            updated_at: row.get("updated_at")?,
            deleted: row.get::<_, i64>("deleted")? != 0,
        })
    }
}

/// A block within a node's document tree.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Block {
    pub id: i64,
    /// Stable identifier referenced by links and exports.
    pub uid: String,
    pub node_id: i64,
    pub parent_block_id: Option<i64>,
    /// Block kind (`paragraph`, `heading`, `code`, …); stored in `type`.
    pub block_type: String,
    pub sort: i64,
    pub content: String,
    /// JSON object of block-specific properties.
    pub props: String,
    pub created_at: String,
    pub updated_at: String,
}

impl Block {
    pub const COLUMNS: &'static str = "id, uid, node_id, parent_block_id, type, sort, content, \
         props, created_at, updated_at";

    pub fn from_row(row: &Row<'_>) -> rusqlite::Result<Self> {
        Ok(Block {
            id: row.get("id")?,
            uid: row.get("uid")?,
            node_id: row.get("node_id")?,
            parent_block_id: row.get("parent_block_id")?,
            block_type: row.get("type")?,
            sort: row.get("sort")?,
            content: row.get("content")?,
            props: row.get("props")?,
            created_at: row.get("created_at")?,
            updated_at: row.get("updated_at")?,
        })
    }
}

/// A global attribute definition.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Attribute {
    pub id: i64,
    pub uid: String,
    pub name: String,
    /// Value type (`text`, `number`, `select`, `date`, …); stored in `type`.
    pub attr_type: String,
    /// JSON array of options for enumerated types.
    pub options: String,
    pub created_at: String,
}

impl Attribute {
    pub const COLUMNS: &'static str = "id, uid, name, type, options, created_at";

    pub fn from_row(row: &Row<'_>) -> rusqlite::Result<Self> {
        Ok(Attribute {
            id: row.get("id")?,
            uid: row.get("uid")?,
            name: row.get("name")?,
            attr_type: row.get("type")?,
            options: row.get("options")?,
            created_at: row.get("created_at")?,
        })
    }
}

/// An attribute value assigned to a node.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct NodeAttrValue {
    pub id: i64,
    pub node_id: i64,
    pub attribute_id: i64,
    pub value: Option<String>,
}

impl NodeAttrValue {
    pub const COLUMNS: &'static str = "id, node_id, attribute_id, value";

    pub fn from_row(row: &Row<'_>) -> rusqlite::Result<Self> {
        Ok(NodeAttrValue {
            id: row.get("id")?,
            node_id: row.get("node_id")?,
            attribute_id: row.get("attribute_id")?,
            value: row.get("value")?,
        })
    }
}

/// A saved view definition.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct View {
    pub id: i64,
    pub uid: String,
    pub name: String,
    /// One of `table`, `board`, `calendar`, `list`.
    pub view_type: String,
    /// JSON filter document.
    pub filter: String,
    /// JSON sort document/array.
    pub sort: String,
    /// JSON grouping document.
    pub group_by: String,
    pub created_at: String,
    pub updated_at: String,
}

impl View {
    pub const COLUMNS: &'static str = "id, uid, name, type, \"filter\", \"sort\", group_by, \
         created_at, updated_at";

    pub fn from_row(row: &Row<'_>) -> rusqlite::Result<Self> {
        Ok(View {
            id: row.get("id")?,
            uid: row.get("uid")?,
            name: row.get("name")?,
            view_type: row.get("type")?,
            filter: row.get("filter")?,
            sort: row.get("sort")?,
            group_by: row.get("group_by")?,
            created_at: row.get("created_at")?,
            updated_at: row.get("updated_at")?,
        })
    }
}

/// A typed edge between two nodes.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Relation {
    pub id: i64,
    pub uid: String,
    pub from_node_id: i64,
    pub to_node_id: i64,
    /// Relation kind; stored in the `type` column.
    pub relation_type: String,
    pub created_at: String,
}

impl Relation {
    pub const COLUMNS: &'static str = "id, uid, from_node_id, to_node_id, type, created_at";

    pub fn from_row(row: &Row<'_>) -> rusqlite::Result<Self> {
        Ok(Relation {
            id: row.get("id")?,
            uid: row.get("uid")?,
            from_node_id: row.get("from_node_id")?,
            to_node_id: row.get("to_node_id")?,
            relation_type: row.get("type")?,
            created_at: row.get("created_at")?,
        })
    }
}

/// An outgoing wiki link from a block.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Link {
    pub id: i64,
    pub src_block_id: i64,
    /// Raw link target text as written in the document.
    pub target: String,
    /// Resolved destination node, when known.
    pub dst_node_id: Option<i64>,
    pub created_at: String,
}

impl Link {
    pub const COLUMNS: &'static str = "id, src_block_id, target, dst_node_id, created_at";

    pub fn from_row(row: &Row<'_>) -> rusqlite::Result<Self> {
        Ok(Link {
            id: row.get("id")?,
            src_block_id: row.get("src_block_id")?,
            target: row.get("target")?,
            dst_node_id: row.get("dst_node_id")?,
            created_at: row.get("created_at")?,
        })
    }
}

/// Attachment metadata for a file stored in the vault.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Attachment {
    pub id: i64,
    pub uid: String,
    pub node_id: i64,
    /// Content hash (algorithm chosen by the service layer).
    pub hash: String,
    pub mime: Option<String>,
    pub size: i64,
    /// Vault-relative path to the stored bytes.
    pub path: String,
    pub created_at: String,
}

impl Attachment {
    pub const COLUMNS: &'static str = "id, uid, node_id, hash, mime, size, path, created_at";

    pub fn from_row(row: &Row<'_>) -> rusqlite::Result<Self> {
        Ok(Attachment {
            id: row.get("id")?,
            uid: row.get("uid")?,
            node_id: row.get("node_id")?,
            hash: row.get("hash")?,
            mime: row.get("mime")?,
            size: row.get("size")?,
            path: row.get("path")?,
            created_at: row.get("created_at")?,
        })
    }
}
