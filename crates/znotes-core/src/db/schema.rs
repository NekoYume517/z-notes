//! Table definitions and the stable row types exposed to the rest of the app.
//!
//! [`SCHEMA_V1`] is migration 1's DDL. Every `CREATE` uses `IF NOT EXISTS` so a
//! re-run cannot fail even if a previous unversioned build left tables behind.
//! Timestamps are ISO-8601 UTC strings; JSON-shaped columns (`props`,
//! `options`, view filters/sorts/groups) are stored as text and validated by
//! the service layer (N8), not the schema.
//!
//! Full-text search is added by migration 2 ([`SCHEMA_V2`], N11): external
//! content FTS5 mirrors of `nodes.title` and `blocks.content`, each backed by
//! two tokenizers. `unicode61` serves word/prefix queries; `trigram` serves
//! substring queries. Triggers keep both mirrors in sync with the base
//! tables, and the migration rebuilds them from any rows already present.
//!
//! Migration 3 ([`SCHEMA_V3`], N57) adds two CJK bigram mirrors so a
//! two-character Chinese query can match the middle of a run of Han
//! characters, which neither `unicode61` (one token per run) nor `trigram`
//! (three characters minimum) can do.
//!
//! Migration 4 ([`SCHEMA_V4`], N35) adds the whiteboard layer: per-block canvas
//! coordinates, the edges drawn between blocks, and each note's viewport
//! (zoom + pan). These tables are a *derived view* of a note whose Markdown body
//! remains the single source of truth — nothing here is a new document format.
//!
//! Migration 5 ([`SCHEMA_V5`], N36) appends a `note_type` column to `nodes`: the
//! *sub-type* of a note (`text` / `task` / `board` / `whiteboard` / `table`).
//! It is deliberately a separate column from `type` (which stays `note` /
//! `folder`), so every existing query, the tree, the soft-delete/trash path and
//! the note CRUD are untouched. Only [`crate::db::node_type`] reads or writes it.
//!
//! Migration 6 ([`SCHEMA_V6`], N35 rework) re-keys the whiteboard cards and
//! edges from block uid to a *section anchor* ([`crate::db::whiteboard`]).
//! Because the old block-uid rows can never resolve again (the editor's save
//! path replaces every block row), the two anchor-keyed tables are recreated
//! with the new column names; the viewport table is unchanged and preserved.
//!
//! Migration 7 ([`SCHEMA_V7`]) makes attachment bytes part of the database:
//! the `blobs` table stores each distinct payload once (keyed by its BLAKE3
//! hash) and `attachments.blob_hash` links a note's reference to it. The
//! on-disk `assets/` copies become a rebuildable cache under
//! `.znotes/cache/attachments/`, never the source of truth. The migration is
//! structure-only: old rows keep `blob_hash = NULL` until a note open
//! backfills them from their legacy files, so no bytes are lost.
//!
//! Migration 8 ([`SCHEMA_V8`]) adds the `note_embeddings` cache table used by
//! the semantic-relatedness experiment. The table persists even while the
//! graph view is not shipped, so vaults opened by such a build remain readable
//! by this version (and the cache is ready if the feature returns).
//!
//! Migration 9 ([`SCHEMA_V9`]) repairs legacy rows stored with the obsolete
//! `type = 'page'`: older importers and older exports defaulted Markdown notes
//! to `page`, but the app only reads notes as `type = 'note'`, so those rows
//! appeared in the tree yet could not be opened, listed or searched. The
//! migration rewrites only `page` rows to `note`; `folder` and any other type
//! are left untouched.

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

-- Attachment metadata. Since migration 7 the bytes live in `blobs`; this table
-- is the per-note reference (an older database may still have `path`-only rows
-- whose bytes sit on disk until a note open backfills them).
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

/// The full-text search schema (migration version 2, N11).
///
/// Four external-content FTS5 tables mirror the two searchable columns:
///
/// | table                   | source column    | tokenizer            |
/// |-------------------------|------------------|----------------------|
/// | `nodes_fts`             | `nodes.title`    | `unicode61` (words)  |
/// | `nodes_fts_trigram`     | `nodes.title`    | `trigram` (substr.)  |
/// | `blocks_fts`            | `blocks.content` | `unicode61` (words)  |
/// | `blocks_fts_trigram`    | `blocks.content` | `trigram` (substr.)  |
///
/// `content=` points at the base table, so the index stores only terms — never
/// a second copy of the text — and `snippet()`/`bm25()` read the current row.
/// The `AFTER INSERT/UPDATE/DELETE` triggers keep every mirror synchronised;
/// the `UPDATE OF` column lists mean unrelated edits (sort order, timestamps,
/// soft-delete flags) do not rewrite index entries. The trailing `rebuild`
/// commands index rows that already existed before this migration ran.
pub const SCHEMA_V2: &str = r#"
CREATE VIRTUAL TABLE IF NOT EXISTS nodes_fts USING fts5(
    title,
    content='nodes',
    content_rowid='id',
    tokenize='unicode61 remove_diacritics 2'
);
CREATE VIRTUAL TABLE IF NOT EXISTS nodes_fts_trigram USING fts5(
    title,
    content='nodes',
    content_rowid='id',
    tokenize='trigram'
);
CREATE VIRTUAL TABLE IF NOT EXISTS blocks_fts USING fts5(
    content,
    content='blocks',
    content_rowid='id',
    tokenize='unicode61 remove_diacritics 2'
);
CREATE VIRTUAL TABLE IF NOT EXISTS blocks_fts_trigram USING fts5(
    content,
    content='blocks',
    content_rowid='id',
    tokenize='trigram'
);

CREATE TRIGGER IF NOT EXISTS nodes_fts_ai AFTER INSERT ON nodes BEGIN
    INSERT INTO nodes_fts(rowid, title) VALUES (new.id, new.title);
    INSERT INTO nodes_fts_trigram(rowid, title) VALUES (new.id, new.title);
END;
CREATE TRIGGER IF NOT EXISTS nodes_fts_ad AFTER DELETE ON nodes BEGIN
    INSERT INTO nodes_fts(nodes_fts, rowid, title) VALUES ('delete', old.id, old.title);
    INSERT INTO nodes_fts_trigram(nodes_fts_trigram, rowid, title)
        VALUES ('delete', old.id, old.title);
END;
CREATE TRIGGER IF NOT EXISTS nodes_fts_au AFTER UPDATE OF title ON nodes BEGIN
    INSERT INTO nodes_fts(nodes_fts, rowid, title) VALUES ('delete', old.id, old.title);
    INSERT INTO nodes_fts_trigram(nodes_fts_trigram, rowid, title)
        VALUES ('delete', old.id, old.title);
    INSERT INTO nodes_fts(rowid, title) VALUES (new.id, new.title);
    INSERT INTO nodes_fts_trigram(rowid, title) VALUES (new.id, new.title);
END;

CREATE TRIGGER IF NOT EXISTS blocks_fts_ai AFTER INSERT ON blocks BEGIN
    INSERT INTO blocks_fts(rowid, content) VALUES (new.id, new.content);
    INSERT INTO blocks_fts_trigram(rowid, content) VALUES (new.id, new.content);
END;
CREATE TRIGGER IF NOT EXISTS blocks_fts_ad AFTER DELETE ON blocks BEGIN
    INSERT INTO blocks_fts(blocks_fts, rowid, content) VALUES ('delete', old.id, old.content);
    INSERT INTO blocks_fts_trigram(blocks_fts_trigram, rowid, content)
        VALUES ('delete', old.id, old.content);
END;
CREATE TRIGGER IF NOT EXISTS blocks_fts_au AFTER UPDATE OF content ON blocks BEGIN
    INSERT INTO blocks_fts(blocks_fts, rowid, content) VALUES ('delete', old.id, old.content);
    INSERT INTO blocks_fts_trigram(blocks_fts_trigram, rowid, content)
        VALUES ('delete', old.id, old.content);
    INSERT INTO blocks_fts(rowid, content) VALUES (new.id, new.content);
    INSERT INTO blocks_fts_trigram(rowid, content) VALUES (new.id, new.content);
END;

INSERT INTO nodes_fts(nodes_fts) VALUES ('rebuild');
INSERT INTO nodes_fts_trigram(nodes_fts_trigram) VALUES ('rebuild');
INSERT INTO blocks_fts(blocks_fts) VALUES ('rebuild');
INSERT INTO blocks_fts_trigram(blocks_fts_trigram) VALUES ('rebuild');
"#;

/// The CJK bigram search schema (migration version 3, N57).
///
/// Adds two FTS5 mirrors that hold the output of the deterministic SQL
/// function `cjk_bigrams(text)` — every adjacent character pair where at least
/// one side is CJK, space-separated (`中文搜索` → `中文 文搜 搜索`). A
/// two-character CJK query then matches a whole token instead of only a token
/// prefix, and the `trigram` index is not involved (it cannot answer a
/// two-character query at all).
///
/// Unlike the mirrors in [`SCHEMA_V2`], these tables own their content: they
/// store the bigram text rather than pointing at the base table, because the
/// indexed text is derived, not a column of `nodes`/`blocks`. That lets the
/// delete triggers use a plain `DELETE … WHERE rowid = …` instead of replaying
/// the original token text, and it keeps `bm25()` ranking available. The cost
/// is the extra stored text, which only exists where the source contains CJK.
///
/// The `AFTER INSERT/UPDATE/DELETE` triggers call `cjk_bigrams()`, which
/// [`crate::search::bigram::register`] installs on every connection before
/// [`crate::db::migrate::migrate`] runs. The trailing `INSERT … SELECT` calls
/// backfill every row that predates this migration (a fresh database has none).
pub const SCHEMA_V3: &str = r#"
CREATE VIRTUAL TABLE IF NOT EXISTS nodes_fts_bigram USING fts5(
    title,
    tokenize='unicode61 remove_diacritics 2'
);
CREATE VIRTUAL TABLE IF NOT EXISTS blocks_fts_bigram USING fts5(
    content,
    tokenize='unicode61 remove_diacritics 2'
);

CREATE TRIGGER IF NOT EXISTS nodes_bigram_ai AFTER INSERT ON nodes BEGIN
    INSERT INTO nodes_fts_bigram(rowid, title) VALUES (new.id, cjk_bigrams(new.title));
END;
CREATE TRIGGER IF NOT EXISTS nodes_bigram_ad AFTER DELETE ON nodes BEGIN
    DELETE FROM nodes_fts_bigram WHERE rowid = old.id;
END;
CREATE TRIGGER IF NOT EXISTS nodes_bigram_au AFTER UPDATE OF title ON nodes BEGIN
    DELETE FROM nodes_fts_bigram WHERE rowid = old.id;
    INSERT INTO nodes_fts_bigram(rowid, title) VALUES (new.id, cjk_bigrams(new.title));
END;

CREATE TRIGGER IF NOT EXISTS blocks_bigram_ai AFTER INSERT ON blocks BEGIN
    INSERT INTO blocks_fts_bigram(rowid, content) VALUES (new.id, cjk_bigrams(new.content));
END;
CREATE TRIGGER IF NOT EXISTS blocks_bigram_ad AFTER DELETE ON blocks BEGIN
    DELETE FROM blocks_fts_bigram WHERE rowid = old.id;
END;
CREATE TRIGGER IF NOT EXISTS blocks_bigram_au AFTER UPDATE OF content ON blocks BEGIN
    DELETE FROM blocks_fts_bigram WHERE rowid = old.id;
    INSERT INTO blocks_fts_bigram(rowid, content) VALUES (new.id, cjk_bigrams(new.content));
END;

INSERT INTO nodes_fts_bigram(rowid, title) SELECT id, cjk_bigrams(title) FROM nodes;
INSERT INTO blocks_fts_bigram(rowid, content) SELECT id, cjk_bigrams(content) FROM blocks;
"#;

/// The whiteboard layout schema (migration version 4, N35).
///
/// A whiteboard is a *presentation* of one note: the Markdown body stays the
/// single source of truth, and these three tables only remember where the blocks
/// were placed, which blocks were linked, and where the camera was left.
///
/// * `whiteboard_layouts` — one row per note that has ever been laid out. The
///   viewport (`zoom`, `pan_x`, `pan_y`) and the per-note timestamp live here so
///   re-opening a note restores the exact camera.
/// * `whiteboard_cards` — one row per placed block: world-space `x`/`y` of the
///   card's top-left corner plus `width`/`height`. The key is the block's stable
///   `uid` (not its rowid), because a note save replaces every block row and
///   only the uid survives; both whiteboard tables therefore cascade through the
///   *note* and are pruned by uid at read time.
/// * `whiteboard_edges` — a directed visual link between two cards. `from_uid`
///   and `to_uid` are block uids; a `CHECK` forbids a self-link and the
///   `UNIQUE` constraint makes a duplicate edge a no-op upsert.
///
/// Everything cascades from `nodes`, so trashing or purging a note (or the whole
/// subtree above it) removes its whiteboard state with it. No existing table is
/// altered: this migration only appends.
pub const SCHEMA_V4: &str = r#"
CREATE TABLE IF NOT EXISTS whiteboard_layouts (
    note_id    INTEGER PRIMARY KEY REFERENCES nodes(id) ON DELETE CASCADE,
    zoom       REAL    NOT NULL DEFAULT 1.0,
    pan_x      REAL    NOT NULL DEFAULT 0.0,
    pan_y      REAL    NOT NULL DEFAULT 0.0,
    updated_at TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE IF NOT EXISTS whiteboard_cards (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    note_id    INTEGER NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
    block_uid  TEXT    NOT NULL,
    x          REAL    NOT NULL DEFAULT 0.0,
    y          REAL    NOT NULL DEFAULT 0.0,
    width      REAL    NOT NULL DEFAULT 260.0,
    height     REAL    NOT NULL DEFAULT 120.0,
    updated_at TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    UNIQUE (note_id, block_uid)
);
CREATE INDEX IF NOT EXISTS idx_whiteboard_cards_note ON whiteboard_cards(note_id);

CREATE TABLE IF NOT EXISTS whiteboard_edges (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    note_id    INTEGER NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
    from_uid   TEXT    NOT NULL,
    to_uid     TEXT    NOT NULL,
    label      TEXT,
    created_at TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    UNIQUE (note_id, from_uid, to_uid),
    CHECK (from_uid <> to_uid)
);
CREATE INDEX IF NOT EXISTS idx_whiteboard_edges_note ON whiteboard_edges(note_id);
CREATE INDEX IF NOT EXISTS idx_whiteboard_edges_from ON whiteboard_edges(note_id, from_uid);
CREATE INDEX IF NOT EXISTS idx_whiteboard_edges_to ON whiteboard_edges(note_id, to_uid);
"#;

/// The note sub-type column (migration version 5, N36).
///
/// `nodes.type` keeps its existing meaning (`note`, `folder`, …); the new
/// `note_type` column records *which kind of note* this is. `ALTER TABLE … ADD
/// COLUMN` is append-only: existing rows read back as `'text'` through the
/// column default, and no query that enumerates columns by name is affected
/// because none of them uses `SELECT *`. An index keeps "count the notes of
/// each kind" cheap without a table scan.
pub const SCHEMA_V5: &str = r#"
ALTER TABLE nodes ADD COLUMN note_type TEXT NOT NULL DEFAULT 'text';
CREATE INDEX IF NOT EXISTS idx_nodes_note_type ON nodes(note_type);
"#;

/// The section-anchor whiteboard schema (migration version 6, N35 rework).
///
/// The original whiteboard tables (migration 4) keyed cards and edges by
/// `blocks.uid`, which the editor's wholesale block replace invalidates on the
/// first save. This migration re-keys them to a **section anchor** derived from
/// the note's Markdown structure (see [`crate::db::whiteboard::sections_of`]).
///
/// The old rows are unusable (their uids are gone), so both tables are dropped
/// and recreated with `anchor_key` / `from_anchor` / `to_anchor`. The viewport
/// table is not touched: `whiteboard_layouts` has no per-card key, so a saved
/// camera survives the re-key. This migration only appends — every earlier
/// migration is unchanged.
pub const SCHEMA_V6: &str = r#"
DROP TABLE IF EXISTS whiteboard_edges;
DROP TABLE IF EXISTS whiteboard_cards;

CREATE TABLE whiteboard_cards (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    note_id    INTEGER NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
    anchor_key TEXT    NOT NULL,
    x          REAL    NOT NULL DEFAULT 0.0,
    y          REAL    NOT NULL DEFAULT 0.0,
    width      REAL    NOT NULL DEFAULT 260.0,
    height     REAL    NOT NULL DEFAULT 120.0,
    updated_at TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    UNIQUE (note_id, anchor_key)
);
CREATE INDEX IF NOT EXISTS idx_whiteboard_cards_note ON whiteboard_cards(note_id);

CREATE TABLE whiteboard_edges (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    note_id     INTEGER NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
    from_anchor TEXT    NOT NULL,
    to_anchor   TEXT    NOT NULL,
    label       TEXT,
    created_at  TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    UNIQUE (note_id, from_anchor, to_anchor),
    CHECK (from_anchor <> to_anchor)
);
CREATE INDEX IF NOT EXISTS idx_whiteboard_edges_note ON whiteboard_edges(note_id);
CREATE INDEX IF NOT EXISTS idx_whiteboard_edges_from ON whiteboard_edges(note_id, from_anchor);
CREATE INDEX IF NOT EXISTS idx_whiteboard_edges_to ON whiteboard_edges(note_id, to_anchor);
"#;

/// The attachment blob schema (migration version 7).
///
/// The database becomes the single source of truth for attachment bytes:
///
/// * `blobs` stores each distinct payload exactly once, keyed by its BLAKE3
///   hash. `mime` is the best-known type, `size` the byte length, and `data`
///   the payload itself;
/// * `attachments.blob_hash` points a per-note reference at its payload. The
///   `NULL` default is deliberate: existing rows were written when bytes only
///   lived on disk, so they are backfilled lazily from their legacy file when
///   their note is next opened (see
///   [`crate::attachments::materialize_note_attachments`]). The migration never
///   touches bytes or old files.
/// * `idx_attachments_blob` makes "which rows reference this blob" cheap for
///   usage accounting and blob cleanup after a HEIC conversion.
///
/// `path` keeps recording where the row's rebuildable cache copy belongs
/// (vault-relative, under `.znotes/cache/attachments/<note_id>/assets/`), so
/// the editor's `noteDir` base and a manual inspection stay meaningful.
pub const SCHEMA_V7: &str = r#"
CREATE TABLE IF NOT EXISTS blobs (
    hash       TEXT    PRIMARY KEY,
    mime       TEXT,
    size       INTEGER NOT NULL,
    data       BLOB    NOT NULL,
    created_at TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

ALTER TABLE attachments ADD COLUMN blob_hash TEXT REFERENCES blobs(hash);
CREATE INDEX IF NOT EXISTS idx_attachments_blob ON attachments(blob_hash);
"#;

/// The semantic-relatedness embedding cache (migration version 8).
///
/// One row per active note that has a cached sentence embedding, keyed by
/// `node_id` and validated against the model id + content hash. The table
/// cascades from `nodes` and is a pure cache: deleting it only costs a rebuild.
///
/// The migration is kept even while the graph view is not shipped: vaults
/// opened by a test build that included semantic relatedness are already at
/// schema version 8, and an older binary must still be able to open them.
pub const SCHEMA_V8: &str = r#"
CREATE TABLE IF NOT EXISTS note_embeddings (
    node_id      INTEGER PRIMARY KEY REFERENCES nodes(id) ON DELETE CASCADE,
    model        TEXT    NOT NULL,
    content_hash TEXT    NOT NULL,
    dim          INTEGER NOT NULL,
    vector       BLOB    NOT NULL,
    updated_at   TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX IF NOT EXISTS idx_note_embeddings_model ON note_embeddings(model);
"#;

/// Normalise legacy `page` nodes to `note` (migration version 9).
///
/// The app's node model only has `note` (document) and `folder` (directory).
/// Early builds' importer / exporter defaulted Markdown notes to `page`; such
/// rows still render in the tree but every note reader (`note::get_note`,
/// `list_notes`, search, tags, the default-folder adoption) filters on
/// `type = 'note'`, so opening one fails with `note <id> not found` and it
/// disappears from the home list and search. This migration is a single
/// idempotent data fix: rewrite every `page` row to `note`. Folders and any
/// other type are not touched. It runs before `adopt_root_notes` on vault open,
/// so legacy root-level `page` rows become ordinary notes and are then adopted
/// into the `默认` folder.
pub const SCHEMA_V9: &str = r#"
UPDATE nodes SET type = 'note' WHERE type = 'page';
"#;

/// AI usage accounting (migration version 10): one row per model request so
/// the settings "用量" page can chart requests and tokens by day and model.
/// Purely local bookkeeping; never part of the vault snapshot or exports.
pub const SCHEMA_V10: &str = r#"
CREATE TABLE IF NOT EXISTS ai_usage (
    id                INTEGER PRIMARY KEY AUTOINCREMENT,
    created_at_ms     INTEGER NOT NULL,
    provider          TEXT    NOT NULL DEFAULT '',
    model             TEXT    NOT NULL DEFAULT '',
    request_kind      TEXT    NOT NULL DEFAULT 'chat',
    session_id        TEXT,
    prompt_tokens     INTEGER NOT NULL DEFAULT 0,
    completion_tokens INTEGER NOT NULL DEFAULT 0,
    total_tokens      INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_ai_usage_created ON ai_usage(created_at_ms);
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

/// Attachment metadata for a payload stored in the database.
///
/// Since migration 7 the payload itself lives in `blobs` and
/// [`Self::blob_hash`] names it. A `None` hash marks a row written before the
/// blob migration (or by a legacy importer): its bytes are still on disk at
/// the recorded [`Self::path`] and are backfilled on the next note open.
/// [`Self::path`] is the vault-relative *cache* path
/// (`.znotes/cache/attachments/<note_id>/assets/<name>`); the cache can be
/// deleted and rebuilt from the blob at any time.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Attachment {
    pub id: i64,
    pub uid: String,
    pub node_id: i64,
    /// Content hash (BLAKE3 for imports; legacy rows may carry an older scheme
    /// until backfill rewrites it).
    pub hash: String,
    pub mime: Option<String>,
    pub size: i64,
    /// Vault-relative path of the rebuildable cache copy.
    pub path: String,
    /// Hash of the `blobs` row holding the authoritative bytes (`None` until
    /// a legacy row is backfilled).
    pub blob_hash: Option<String>,
    pub created_at: String,
}

impl Attachment {
    pub const COLUMNS: &'static str =
        "id, uid, node_id, hash, mime, size, path, blob_hash, created_at";

    pub fn from_row(row: &Row<'_>) -> rusqlite::Result<Self> {
        Ok(Attachment {
            id: row.get("id")?,
            uid: row.get("uid")?,
            node_id: row.get("node_id")?,
            hash: row.get("hash")?,
            mime: row.get("mime")?,
            size: row.get("size")?,
            path: row.get("path")?,
            blob_hash: row.get("blob_hash")?,
            created_at: row.get("created_at")?,
        })
    }
}
