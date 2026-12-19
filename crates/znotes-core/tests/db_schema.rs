//! Integration tests for the SQLite schema, migrations, and cascade rules.

use rusqlite::{params, Connection};
use tempfile::tempdir;
use znotes_core::db::{self, attr, block, migrate, open_db, LATEST_VERSION};

/// Open a freshly migrated database under a temporary vault.
fn temp_db() -> (tempfile::TempDir, Connection) {
    let dir = tempdir().unwrap();
    let conn = open_db(dir.path().join(".znotes").join("index.db")).unwrap();
    (dir, conn)
}

fn insert_node(
    conn: &Connection,
    parent: Option<i64>,
    node_type: &str,
    title: &str,
    sort: i64,
) -> i64 {
    conn.execute(
        "INSERT INTO nodes (uid, parent_id, type, title, sort) VALUES (?1, ?2, ?3, ?4, ?5)",
        params![db::new_uid(), parent, node_type, title, sort],
    )
    .unwrap();
    conn.last_insert_rowid()
}

fn insert_block(
    conn: &Connection,
    node_id: i64,
    parent: Option<i64>,
    block_type: &str,
    sort: i64,
    content: &str,
) -> i64 {
    conn.execute(
        "INSERT INTO blocks (uid, node_id, parent_block_id, type, sort, content, props) \
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, '{}')",
        params![db::new_uid(), node_id, parent, block_type, sort, content],
    )
    .unwrap();
    conn.last_insert_rowid()
}

#[test]
fn wal_and_foreign_keys_are_enabled() {
    let (_dir, conn) = temp_db();

    let journal: String = conn
        .query_row("PRAGMA journal_mode", [], |row| row.get(0))
        .unwrap();
    assert_eq!(journal.to_ascii_lowercase(), "wal");

    let foreign_keys: i64 = conn
        .query_row("PRAGMA foreign_keys", [], |row| row.get(0))
        .unwrap();
    assert_eq!(foreign_keys, 1);

    assert_eq!(migrate::current_version(&conn).unwrap(), LATEST_VERSION);
}

#[test]
fn schema_contains_all_contract_tables() {
    let (_dir, conn) = temp_db();

    let mut stmt = conn
        .prepare(
            "SELECT name FROM sqlite_master \
             WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
        )
        .unwrap();
    let tables: Vec<String> = stmt
        .query_map([], |row| row.get(0))
        .unwrap()
        .collect::<rusqlite::Result<_>>()
        .unwrap();

    for expected in [
        "attachments",
        "attributes",
        "blobs",
        "blocks",
        "links",
        "node_attr_values",
        "nodes",
        "note_embeddings",
        "relations",
        "schema_version",
        "views",
    ] {
        assert!(
            tables.iter().any(|t| t == expected),
            "missing table {expected}; have {tables:?}"
        );
    }
}

#[test]
fn migrations_are_idempotent() {
    let (_dir, mut conn) = temp_db();

    assert_eq!(migrate::migrate(&mut conn).unwrap(), LATEST_VERSION);
    assert_eq!(migrate::migrate(&mut conn).unwrap(), LATEST_VERSION);

    // One ledger row per applied migration; re-running must not add any.
    let applied: i64 = conn
        .query_row("SELECT COUNT(*) FROM schema_version", [], |row| row.get(0))
        .unwrap();
    assert_eq!(applied, i64::from(LATEST_VERSION));

    let version: u32 = conn
        .query_row("SELECT MAX(version) FROM schema_version", [], |row| {
            row.get(0)
        })
        .unwrap();
    assert_eq!(version, LATEST_VERSION);
}

#[test]
fn attachment_blobs_schema_is_present() {
    let (_dir, conn) = temp_db();

    // The payload table holds one row per content hash.
    let blob_columns: Vec<String> = conn
        .prepare("PRAGMA table_info(blobs)")
        .unwrap()
        .query_map([], |row| row.get(1))
        .unwrap()
        .collect::<rusqlite::Result<_>>()
        .unwrap();
    for expected in ["hash", "mime", "size", "data", "created_at"] {
        assert!(blob_columns.iter().any(|name| name == expected), "{expected}");
    }

    // Every attachment can point at its blob; the link starts NULL on legacy
    // rows and is backfilled later.
    let attachment_columns: Vec<String> = conn
        .prepare("PRAGMA table_info(attachments)")
        .unwrap()
        .query_map([], |row| row.get(1))
        .unwrap()
        .collect::<rusqlite::Result<_>>()
        .unwrap();
    assert!(attachment_columns.iter().any(|name| name == "blob_hash"));

    let indexes: Vec<String> = conn
        .prepare(
            "SELECT name FROM sqlite_master WHERE type = 'index' \
             AND name = 'idx_attachments_blob'",
        )
        .unwrap()
        .query_map([], |row| row.get(0))
        .unwrap()
        .collect::<rusqlite::Result<_>>()
        .unwrap();
    assert_eq!(indexes, vec!["idx_attachments_blob".to_string()]);
}

#[test]
fn nodes_and_block_tree_roundtrip() {
    let (_dir, conn) = temp_db();

    let root_id = insert_node(&conn, None, "page", "Root", 0);
    let child_id = insert_node(&conn, Some(root_id), "page", "Child", 1);

    let root = db::get_node(&conn, root_id).unwrap().unwrap();
    assert_eq!(root.title, "Root");
    assert_eq!(root.parent_id, None);
    assert!(!root.deleted);
    assert_eq!(root.uid.len(), 32);

    let child = db::get_node(&conn, child_id).unwrap().unwrap();
    assert_eq!(child.parent_id, Some(root_id));

    let roots = db::child_nodes(&conn, None).unwrap();
    assert_eq!(roots.len(), 1);
    assert_eq!(roots[0].id, root_id);

    let children = db::child_nodes(&conn, Some(root_id)).unwrap();
    assert_eq!(children.len(), 1);
    assert_eq!(children[0].id, child_id);

    let top = insert_block(&conn, root_id, None, "paragraph", 0, "top");
    let nested = insert_block(&conn, root_id, Some(top), "paragraph", 0, "nested");
    let sibling = insert_block(&conn, root_id, None, "heading", 1, "second");

    let nested_row = block::get_block(&conn, nested).unwrap().unwrap();
    assert_eq!(nested_row.parent_block_id, Some(top));
    assert_eq!(nested_row.content, "nested");
    assert_eq!(nested_row.props, "{}");
    let by_uid = block::get_block_by_uid(&conn, &nested_row.uid)
        .unwrap()
        .unwrap();
    assert_eq!(by_uid.id, nested);

    let all = block::blocks_for_node(&conn, root_id).unwrap();
    assert_eq!(all.len(), 3);

    let top_level = block::child_blocks(&conn, None).unwrap();
    assert_eq!(
        top_level.iter().map(|b| b.id).collect::<Vec<_>>(),
        vec![top, sibling]
    );
    let nested_children = block::child_blocks(&conn, Some(top)).unwrap();
    assert_eq!(nested_children.len(), 1);
    assert_eq!(nested_children[0].id, nested);
}

#[test]
fn foreign_keys_reject_orphans() {
    let (_dir, conn) = temp_db();

    let err = conn.execute(
        "INSERT INTO blocks (uid, node_id, type) VALUES (?1, 999_999, 'paragraph')",
        [db::new_uid()],
    );
    assert!(err.is_err(), "block referencing a missing node must fail");
}

#[test]
fn deleting_a_node_cascades_dependents() {
    let (_dir, conn) = temp_db();

    let node_a = insert_node(&conn, None, "page", "A", 0);
    let node_a_child = insert_node(&conn, Some(node_a), "page", "A child", 0);
    let node_b = insert_node(&conn, None, "page", "B", 1);

    let top = insert_block(&conn, node_a, None, "paragraph", 0, "hello");
    let _nested = insert_block(&conn, node_a, Some(top), "paragraph", 0, "nested");

    let attr_id = {
        conn.execute(
            "INSERT INTO attributes (uid, name, type, options) VALUES (?1, 'status', 'select', '[\"todo\",\"done\"]')",
            [db::new_uid()],
        )
        .unwrap();
        conn.last_insert_rowid()
    };
    conn.execute(
        "INSERT INTO node_attr_values (node_id, attribute_id, value) VALUES (?1, ?2, 'todo')",
        params![node_a, attr_id],
    )
    .unwrap();

    conn.execute(
        "INSERT INTO relations (uid, from_node_id, to_node_id, type) VALUES (?1, ?2, ?3, 'depends-on')",
        params![db::new_uid(), node_a, node_b],
    )
    .unwrap();

    conn.execute(
        "INSERT INTO links (src_block_id, target, dst_node_id) VALUES (?1, 'B', ?2)",
        params![top, node_b],
    )
    .unwrap();

    conn.execute(
        "INSERT INTO attachments (uid, node_id, hash, mime, size, path) \
         VALUES (?1, ?2, 'sha256:abc', 'image/png', 42, 'attachments/a.png')",
        params![db::new_uid(), node_a],
    )
    .unwrap();

    let view_uid = db::new_uid();
    conn.execute(
        "INSERT INTO views (uid, name, type) VALUES (?1, 'All pages', 'table')",
        [&view_uid],
    )
    .unwrap();

    conn.execute("DELETE FROM nodes WHERE id = ?1", [node_a])
        .unwrap();

    let count = |table: &str| -> i64 {
        conn.query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |row| {
            row.get(0)
        })
        .unwrap()
    };

    // The subtree is gone, and so is everything hanging off it.
    assert_eq!(count("nodes"), 1, "only node B should remain");
    assert_eq!(count("blocks"), 0);
    assert_eq!(count("node_attr_values"), 0);
    assert_eq!(count("links"), 0);
    assert_eq!(count("attachments"), 0);
    assert_eq!(count("relations"), 0);

    // Global definitions and saved views survive node deletion.
    assert_eq!(count("attributes"), 1);
    assert_eq!(count("views"), 1);

    assert!(db::get_node(&conn, node_a_child).unwrap().is_none());
    assert!(db::get_node(&conn, node_b).unwrap().is_some());
}

#[test]
fn attachments_and_links_are_queryable() {
    let (_dir, conn) = temp_db();

    let node_id = insert_node(&conn, None, "page", "Doc", 0);
    let block_id = insert_block(&conn, node_id, None, "paragraph", 0, "see [[Doc]]");

    conn.execute(
        "INSERT INTO links (src_block_id, target, dst_node_id) VALUES (?1, 'Doc', ?2)",
        params![block_id, node_id],
    )
    .unwrap();
    let links = db::links_from_block(&conn, block_id).unwrap();
    assert_eq!(links.len(), 1);
    assert_eq!(links[0].target, "Doc");
    assert_eq!(links[0].dst_node_id, Some(node_id));

    conn.execute(
        "INSERT INTO attachments (uid, node_id, hash, mime, size, path) \
         VALUES (?1, ?2, 'sha256:def', 'application/pdf', 128, 'attachments/b.pdf')",
        params![db::new_uid(), node_id],
    )
    .unwrap();
    let attachments = db::attachments_for_node(&conn, node_id).unwrap();
    assert_eq!(attachments.len(), 1);
    assert_eq!(attachments[0].hash, "sha256:def");
    assert_eq!(attachments[0].size, 128);

    let fetched = db::get_attachment(&conn, attachments[0].id)
        .unwrap()
        .unwrap();
    assert_eq!(fetched.path, "attachments/b.pdf");
}

#[test]
fn attributes_and_values_roundtrip() {
    let (_dir, conn) = temp_db();

    let node_id = insert_node(&conn, None, "page", "Task", 0);
    conn.execute(
        "INSERT INTO attributes (uid, name, type, options) \
         VALUES (?1, 'priority', 'select', '[\"low\",\"high\"]')",
        [db::new_uid()],
    )
    .unwrap();

    let attribute = attr::get_attribute_by_name(&conn, "priority")
        .unwrap()
        .unwrap();
    assert_eq!(attribute.attr_type, "select");
    assert_eq!(attribute.options, "[\"low\",\"high\"]");
    assert_eq!(
        attr::get_attribute(&conn, attribute.id).unwrap().unwrap(),
        attribute
    );
    assert_eq!(attr::list_attributes(&conn).unwrap().len(), 1);

    conn.execute(
        "INSERT INTO node_attr_values (node_id, attribute_id, value) VALUES (?1, ?2, 'high')",
        params![node_id, attribute.id],
    )
    .unwrap();

    let values = attr::attribute_values(&conn, node_id).unwrap();
    assert_eq!(values.len(), 1);
    assert_eq!(values[0].value.as_deref(), Some("high"));
    assert_eq!(values[0].attribute_id, attribute.id);
}

#[test]
fn views_store_filter_sort_and_group_definitions() {
    let (_dir, conn) = temp_db();

    conn.execute(
        "INSERT INTO views (uid, name, type, \"filter\", \"sort\", group_by) \
         VALUES (?1, 'Board by status', 'board', \
                 '{\"all\":[{\"field\":\"type\",\"eq\":\"task\"}]}', \
                 '[{\"field\":\"sort\",\"dir\":\"asc\"}]', \
                 '{\"field\":\"status\"}')",
        [db::new_uid()],
    )
    .unwrap();
    let view_id = conn.last_insert_rowid();

    let view = attr::get_view(&conn, view_id).unwrap().unwrap();
    assert_eq!(view.name, "Board by status");
    assert_eq!(view.view_type, "board");
    assert_eq!(
        view.filter,
        "{\"all\":[{\"field\":\"type\",\"eq\":\"task\"}]}"
    );
    assert_eq!(view.sort, "[{\"field\":\"sort\",\"dir\":\"asc\"}]");
    assert_eq!(view.group_by, "{\"field\":\"status\"}");

    let views = attr::list_views(&conn).unwrap();
    assert_eq!(views.len(), 1);
    assert_eq!(views[0].uid.len(), 32);

    // Only the four contract view kinds are accepted.
    let err = conn.execute(
        "INSERT INTO views (uid, name, type) VALUES (?1, 'Bad', 'gallery')",
        [db::new_uid()],
    );
    assert!(err.is_err(), "unsupported view type must be rejected");
}

#[test]
fn transaction_helper_rolls_back_on_error() {
    let (_dir, mut conn) = temp_db();

    let result: Result<(), db::DbError> = db::with_transaction(&mut conn, |tx| {
        tx.execute(
            "INSERT INTO nodes (uid, type, title) VALUES (?1, 'page', 'Doomed')",
            [db::new_uid()],
        )?;
        Err(db::DbError::WalNotEnabled("intentional".into()))
    });
    assert!(result.is_err());

    let count: i64 = conn
        .query_row("SELECT COUNT(*) FROM nodes", [], |row| row.get(0))
        .unwrap();
    assert_eq!(count, 0, "failed transaction must roll back");
}

fn node_type_of(conn: &Connection, id: i64) -> String {
    conn.query_row("SELECT type FROM nodes WHERE id = ?1", [id], |row| row.get(0))
        .unwrap()
}

fn parent_of(conn: &Connection, id: i64) -> Option<i64> {
    conn.query_row("SELECT parent_id FROM nodes WHERE id = ?1", [id], |row| row.get(0))
        .unwrap()
}

#[test]
fn migration_9_rewrites_legacy_page_nodes_to_note_and_is_idempotent() {
    // Simulate a vault written by an older build: reset the ledger to version 8
    // and store legacy `page` rows, a folder and an already-correct note.
    let (_dir, mut conn) = temp_db();
    conn.execute("DELETE FROM schema_version WHERE version >= 9", [])
        .unwrap();
    assert_eq!(migrate::current_version(&conn).unwrap(), 8);

    let page_id = insert_node(&conn, None, "page", "旧版导入笔记", 0);
    let page_block = insert_block(&conn, page_id, None, "paragraph", 0, "正文");
    let folder_id = insert_node(&conn, None, "folder", "默认", 1);
    let note_id = insert_node(&conn, Some(folder_id), "note", "正常笔记", 0);
    // Any other type (not `page`) must be left untouched.
    let other_id = insert_node(&conn, Some(folder_id), "canvas", "其他类型", 1);

    // Before migration the legacy row cannot be opened as a note.
    assert!(matches!(
        znotes_core::note::get_note(&conn, page_id),
        Err(znotes_core::tree::TreeError::NotFound(_))
    ));

    // Opening the vault runs `migrate`, which applies migration 9.
    let version = migrate::migrate(&mut conn).unwrap();
    assert_eq!(version, LATEST_VERSION);
    assert!(LATEST_VERSION >= 9);

    assert_eq!(node_type_of(&conn, page_id), "note", "legacy page rows become notes");
    assert_eq!(node_type_of(&conn, folder_id), "folder", "folders are untouched");
    assert_eq!(node_type_of(&conn, note_id), "note");
    assert_eq!(node_type_of(&conn, other_id), "canvas", "unrelated types are untouched");

    // The repaired row is now readable as a note (this was `note <id> not found`).
    let repaired = znotes_core::note::get_note(&conn, page_id).unwrap();
    assert_eq!(repaired.node.node_type, "note");
    assert_eq!(repaired.node.title, "旧版导入笔记");
    assert_eq!(repaired.blocks.len(), 1);
    assert_eq!(repaired.blocks[0].id, page_block);

    // The root-level page row now has type `note`, so the vault-open adoption
    // (`adopt_root_notes`, run right after migrations) moves it into `默认`.
    let moved = znotes_core::default_folder::adopt_root_notes(&conn).unwrap();
    assert_eq!(moved, 1, "the repaired root note is adopted into 默认");
    let default_folder = znotes_core::default_folder::find_default_folder(&conn)
        .unwrap()
        .unwrap();
    assert_eq!(parent_of(&conn, page_id), Some(default_folder.id));
    let listed = znotes_core::note::list_notes(
        &conn,
        &znotes_core::note::NoteQuery {
            sort: znotes_core::note::NoteSort::Updated,
            desc: true,
            limit: 50,
            cursor: None,
        },
    )
    .unwrap();
    assert!(
        listed.notes.iter().any(|n| n.id == page_id),
        "the repaired note appears in the note list"
    );

    // Idempotent: running the migration again changes nothing and adds no ledger row.
    assert_eq!(migrate::migrate(&mut conn).unwrap(), LATEST_VERSION);
    let ledger: i64 = conn
        .query_row("SELECT COUNT(*) FROM schema_version WHERE version = 9", [], |row| {
            row.get(0)
        })
        .unwrap();
    assert_eq!(ledger, 1);
    assert_eq!(node_type_of(&conn, page_id), "note");
    assert_eq!(parent_of(&conn, page_id), Some(default_folder.id));
}
