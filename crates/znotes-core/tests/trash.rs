//! Integration tests for the N21 trash.
//!
//! Covers the four contract points end to end against a freshly migrated,
//! file-backed database (so WAL and foreign keys match production):
//!
//! * deleting moves the node (and its subtree) into `.znotes/trash` and records
//!   the original tree path;
//! * a restore whose target path is occupied appends a suffix instead of
//!   overwriting;
//! * the startup retention sweep removes trash older than 30 days;
//! * after a restore the blocks and the tree position are exactly what they
//!   were before the delete.
//!
//! N44 moved the user-facing delete onto this module: `tree::delete_node` is a
//! soft delete that writes a snapshot and only flips `deleted = 1`, the
//! retention sweep is the sole physical removal (through
//! `tree::hard_delete_node`), and only records past the window are purged.

use std::fs;
use std::path::PathBuf;

use rusqlite::Connection;
use tempfile::tempdir;
use znotes_core::attachments::import_attachment;
use znotes_core::db::{self, open_db};
use znotes_core::index::backlinks;
use znotes_core::note;
use znotes_core::trash;
use znotes_core::tree;

fn temp_db() -> (tempfile::TempDir, PathBuf, Connection) {
    let dir = tempdir().unwrap();
    let db_path = dir.path().join(".znotes").join("index.db");
    let conn = open_db(&db_path).unwrap();
    (dir, db_path, conn)
}

/// "Now" shifted by `days`, computed by SQLite so it uses the same clock and
/// timestamp format as the trash records.
fn shifted(conn: &Connection, days: i64) -> String {
    conn.query_row(
        "SELECT strftime('%Y-%m-%dT%H:%M:%fZ', 'now', ?1)",
        [format!("+{days} days")],
        |row| row.get(0),
    )
    .unwrap()
}

/// "Now" shifted `days` into the past, in the trash record timestamp format.
fn ago(conn: &Connection, days: i64) -> String {
    conn.query_row(
        "SELECT strftime('%Y-%m-%dT%H:%M:%fZ', 'now', ?1)",
        [format!("-{days} days")],
        |row| row.get(0),
    )
    .unwrap()
}

/// Rewrite the snapshot for `uid` so its `deleted_at` is `days` in the past,
/// simulating a record that has been sitting in the trash for a while.
fn age_snapshot(conn: &Connection, db_path: &PathBuf, uid: &str, days: i64) {
    let stamp = ago(conn, days);
    let dir = trash::trash_dir(db_path);
    let mut found = false;
    for item in fs::read_dir(&dir).unwrap() {
        let path = item.unwrap().path();
        if path.extension().and_then(|ext| ext.to_str()) != Some("toml") {
            continue;
        }
        let mut record: trash::TrashRecord =
            toml::from_str(&fs::read_to_string(&path).unwrap()).unwrap();
        if record.uid != uid {
            continue;
        }
        record.deleted_at = stamp.clone();
        fs::write(&path, toml::to_string(&record).unwrap()).unwrap();
        found = true;
    }
    assert!(found, "no snapshot for uid `{uid}`");
}

/// Every `*.toml` file currently in the trash directory, sorted for stable
/// assertions. Snapshots are named by a hash of the uid, so tests inspect the
/// directory rather than assuming a file name.
fn trash_files(db_path: &PathBuf) -> Vec<PathBuf> {
    let dir = trash::trash_dir(db_path);
    let mut files: Vec<PathBuf> = match fs::read_dir(&dir) {
        Ok(read) => read
            .filter_map(|item| item.ok().map(|item| item.path()))
            .filter(|path| path.extension().and_then(|ext| ext.to_str()) == Some("toml"))
            .collect(),
        Err(_) => Vec::new(),
    };
    files.sort();
    files
}

/// The single snapshot file in the trash directory (panics unless exactly one).
fn only_snapshot(db_path: &PathBuf) -> PathBuf {
    let files = trash_files(db_path);
    assert_eq!(
        files.len(),
        1,
        "expected exactly one snapshot, found {files:?}"
    );
    files.into_iter().next().unwrap()
}

/// Insert a node row with a caller-chosen (possibly hostile) uid, bypassing the
/// normal uid generation so the trash path logic is exercised directly.
fn insert_raw_node(conn: &Connection, uid: &str, title: &str) -> i64 {
    conn.execute(
        "INSERT INTO nodes (uid, parent_id, type, title, sort) VALUES (?1, NULL, 'note', ?2, 0)",
        rusqlite::params![uid, title],
    )
    .unwrap();
    conn.last_insert_rowid()
}

/// Length of a hashed snapshot file name: 64 hex chars + ".toml".
const HASHED_NAME_LEN: usize = 64 + ".toml".len();

fn visible_ids(conn: &Connection) -> Vec<i64> {
    tree::list_tree(conn)
        .unwrap()
        .into_iter()
        .map(|entry| entry.node.id)
        .collect()
}

#[test]
fn trash_moves_the_subtree_into_znotes_trash_and_records_the_original_path() {
    let (_dir, db_path, conn) = temp_db();
    let project = tree::create_node(&conn, None, "folder", "项目").unwrap();
    let note = note::create_note(&conn, Some(project.id), "路线图", Some("第一段正文")).unwrap();
    let before = note::get_note(&conn, note.node.id).unwrap();

    let entry = trash::trash_node(&conn, &db_path, note.node.id).unwrap();

    assert_eq!(entry.original_path, "项目 / 路线图");
    assert_eq!(entry.original_parent_id, Some(project.id));
    assert_eq!(entry.node_count, 1);
    assert_eq!(entry.block_count, 1);
    assert_eq!(entry.deleted_at.len(), 24, "ISO-8601 UTC timestamp");

    // The snapshot sits under .znotes/trash and carries the body text.
    let record = only_snapshot(&db_path);
    assert!(record.is_file(), "snapshot missing at {}", record.display());
    let snapshot = fs::read_to_string(&record).unwrap();
    assert!(snapshot.contains("第一段正文"));
    assert!(snapshot.contains("项目 / 路线图"));

    // The tree no longer shows the node, but the rows were only soft-deleted,
    // so the content is still there for an exact restore.
    assert!(!visible_ids(&conn).contains(&note.node.id));
    assert!(visible_ids(&conn).contains(&project.id));
    let row = db::get_node(&conn, note.node.id).unwrap().unwrap();
    assert!(row.deleted);
    assert_eq!(
        db::block::blocks_for_node(&conn, note.node.id).unwrap(),
        before.blocks
    );

    assert_eq!(trash::list_trash(&db_path).unwrap(), vec![entry]);
}

#[test]
fn trashing_a_folder_moves_and_restores_its_whole_subtree() {
    let (_dir, db_path, conn) = temp_db();
    let root = tree::create_node(&conn, None, "folder", "资料").unwrap();
    let child = tree::create_node(&conn, Some(root.id), "folder", "子目录").unwrap();
    let note = note::create_note(&conn, Some(child.id), "笔记", Some("内容")).unwrap();

    let entry = trash::trash_node(&conn, &db_path, root.id).unwrap();
    assert_eq!(entry.node_count, 3);
    assert_eq!(entry.original_path, "资料");
    assert!(visible_ids(&conn).is_empty());

    let restored = trash::restore_node(&conn, &db_path, &root.uid).unwrap();
    assert_eq!(restored.id, root.id);
    assert_eq!(restored.parent_id, None);
    assert!(!restored.deleted);

    let shape: Vec<(i64, i32)> = tree::list_tree(&conn)
        .unwrap()
        .into_iter()
        .map(|entry| (entry.node.id, entry.depth))
        .collect();
    assert_eq!(shape, vec![(root.id, 0), (child.id, 1), (note.node.id, 2)]);
    assert!(!note::get_note(&conn, note.node.id).unwrap().node.deleted);
}

#[test]
fn restore_returns_the_exact_content_and_path() {
    let (_dir, db_path, conn) = temp_db();
    let project = tree::create_node(&conn, None, "folder", "项目").unwrap();
    let note =
        note::create_note(&conn, Some(project.id), "路线图", Some("正文 A\n\n正文 B")).unwrap();
    let before = note::get_note(&conn, note.node.id).unwrap();

    trash::trash_node(&conn, &db_path, note.node.id).unwrap();
    let restored = trash::restore_node(&conn, &db_path, &note.node.uid).unwrap();

    assert_eq!(restored.id, note.node.id);
    assert_eq!(restored.uid, note.node.uid);
    assert_eq!(restored.parent_id, Some(project.id));
    assert_eq!(restored.title, before.node.title);
    assert_eq!(restored.sort, before.node.sort);
    assert_eq!(restored.created_at, before.node.created_at);
    assert!(!restored.deleted);

    let after = note::get_note(&conn, note.node.id).unwrap();
    assert_eq!(after.blocks, before.blocks);
    assert_eq!(after.node.created_at, before.node.created_at);

    // The item is back under the same parent at the same depth.
    let position = tree::list_tree(&conn)
        .unwrap()
        .into_iter()
        .find(|entry| entry.node.id == note.node.id)
        .expect("restored node is in the tree");
    assert_eq!(position.depth, 1);
    assert_eq!(position.node.parent_id, Some(project.id));

    // The snapshot was consumed.
    assert!(trash::list_trash(&db_path).unwrap().is_empty());
    assert!(trash_files(&db_path).is_empty());
}

#[test]
fn restore_appends_a_suffix_when_the_path_is_occupied() {
    let (_dir, db_path, conn) = temp_db();
    let project = tree::create_node(&conn, None, "folder", "项目").unwrap();
    let original = note::create_note(&conn, Some(project.id), "路线图", Some("原内容")).unwrap();
    let entry = trash::trash_node(&conn, &db_path, original.node.id).unwrap();

    // While the note is in the trash, another note takes the same path.
    let replacement = note::create_note(&conn, Some(project.id), "路线图", Some("新内容")).unwrap();

    let restored = trash::restore_node(&conn, &db_path, &original.node.uid).unwrap();

    assert_eq!(restored.title, "路线图 (1)");
    assert_eq!(restored.parent_id, Some(project.id));
    assert_eq!(
        note::get_note(&conn, restored.id).unwrap().blocks,
        original.blocks
    );
    // The occupied path was not overwritten.
    assert_eq!(
        note::get_note(&conn, replacement.node.id)
            .unwrap()
            .node
            .title,
        "路线图"
    );
    assert_eq!(
        db::block::blocks_for_node(&conn, replacement.node.id).unwrap()[0].content,
        "新内容"
    );
    // The recorded path stays the one the user deleted.
    assert_eq!(entry.original_path, "项目 / 路线图");

    let sibling_titles: Vec<String> = tree::list_tree(&conn)
        .unwrap()
        .into_iter()
        .filter(|entry| entry.node.parent_id == Some(project.id))
        .map(|entry| entry.node.title)
        .collect();
    assert_eq!(sibling_titles.len(), 2);
    assert_ne!(sibling_titles[0], sibling_titles[1]);
}

#[test]
fn startup_cleanup_purges_records_after_thirty_days() {
    let (_dir, db_path, conn) = temp_db();
    let note = note::create_note(&conn, None, "待清理", Some("旧内容")).unwrap();
    trash::trash_node(&conn, &db_path, note.node.id).unwrap();

    // One day of age: retained.
    let report = trash::purge_expired_at(&conn, &db_path, 30, &shifted(&conn, 1)).unwrap();
    assert_eq!(report.scanned, 1);
    assert_eq!(report.purged, 0);
    assert_eq!(trash::list_trash(&db_path).unwrap().len(), 1);

    // 31 days of age: the record and its soft-deleted rows are removed.
    let report = trash::purge_expired_at(&conn, &db_path, 30, &shifted(&conn, 31)).unwrap();
    assert_eq!(report.scanned, 1);
    assert_eq!(report.purged, 1);
    assert!(trash::list_trash(&db_path).unwrap().is_empty());
    assert!(db::get_node(&conn, note.node.id).unwrap().is_none());
    assert!(db::block::blocks_for_node(&conn, note.node.id)
        .unwrap()
        .is_empty());
    assert!(trash_files(&db_path).is_empty());

    // The startup entry point uses the real clock and keeps a fresh record.
    let fresh = note::create_note(&conn, None, "新笔记", None).unwrap();
    trash::trash_node(&conn, &db_path, fresh.node.id).unwrap();
    let report = trash::cleanup_expired(&conn, &db_path).unwrap();
    assert_eq!(report.scanned, 1);
    assert_eq!(report.purged, 0);
    assert_eq!(trash::list_trash(&db_path).unwrap().len(), 1);
    assert!(db::get_node(&conn, fresh.node.id).unwrap().unwrap().deleted);
}

/* -------------------------------------------------------------------------- */
/* N44: the user-facing delete goes through the trash                          */
/* -------------------------------------------------------------------------- */

/// `tree::delete_node` must write a trash record and keep every row.
#[test]
fn delete_node_soft_deletes_and_shows_up_in_the_trash() {
    let (_dir, db_path, conn) = temp_db();
    let folder = tree::create_node(&conn, None, "folder", "归档").unwrap();
    let note = note::create_note(&conn, Some(folder.id), "周报", Some("第一段")).unwrap();
    let before_blocks = db::block::blocks_for_node(&conn, note.node.id).unwrap();

    assert!(tree::delete_node(&conn, &db_path, note.node.id).unwrap());

    // The trash lists the item with the path it was deleted from.
    let entries = trash::list_trash(&db_path).unwrap();
    assert_eq!(entries.len(), 1);
    assert_eq!(entries[0].uid, note.node.uid);
    assert_eq!(entries[0].original_path, "归档 / 周报");
    assert_eq!(entries[0].original_parent_id, Some(folder.id));

    // No physical delete: the row is still there with `deleted = 1`, and its
    // blocks were left untouched.
    let row = db::get_node(&conn, note.node.id)
        .unwrap()
        .expect("delete_node must not remove the row");
    assert!(row.deleted);
    assert_eq!(
        db::block::blocks_for_node(&conn, note.node.id).unwrap(),
        before_blocks
    );

    // The tree no longer shows it, the folder still does.
    let visible = visible_ids(&conn);
    assert!(!visible.contains(&note.node.id));
    assert!(visible.contains(&folder.id));
}

/// Deleting an unknown or already-trashed node reports `false` and does not
/// write a second snapshot.
#[test]
fn delete_node_reports_false_for_unknown_or_already_trashed_nodes() {
    let (_dir, db_path, conn) = temp_db();
    let note = note::create_note(&conn, None, "一次性", None).unwrap();

    assert!(tree::delete_node(&conn, &db_path, note.node.id).unwrap());
    assert!(!tree::delete_node(&conn, &db_path, note.node.id).unwrap());
    assert!(!tree::delete_node(&conn, &db_path, 999_999).unwrap());
    assert_eq!(trash::list_trash(&db_path).unwrap().len(), 1);
}

/// N65: a soft delete only flips `nodes.deleted`; the attachment and link rows
/// that hang off the note must survive, so a restore is byte-exact.
#[test]
fn soft_delete_keeps_attachment_and_link_rows_and_restore_resolves_backlinks() {
    let (dir, db_path, conn) = temp_db();
    let target = note::create_note(&conn, None, "目标", Some("正文")).unwrap();
    let source = note::create_note(&conn, None, "来源", Some("参见 [[目标]]")).unwrap();
    let block = source.blocks[0].id;
    backlinks::reindex_block(&conn, block, "参见 [[目标]]").unwrap();
    import_attachment(
        &conn,
        dir.path(),
        source.node.id,
        "notes",
        "pic.png",
        b"payload",
    )
    .unwrap();

    let count = |table: &str| -> i64 {
        conn.query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |row| {
            row.get(0)
        })
        .unwrap()
    };
    assert_eq!(backlinks::backlinks(&conn, target.node.id).unwrap().len(), 1);
    assert_eq!(count("links"), 1);
    assert_eq!(count("attachments"), 1);

    assert!(tree::delete_node(&conn, &db_path, source.node.id).unwrap());

    // The node is soft-deleted; nothing below it was touched.
    assert!(db::get_node(&conn, source.node.id).unwrap().unwrap().deleted);
    assert_eq!(count("links"), 1, "the link row must survive the trash");
    assert_eq!(
        count("attachments"),
        1,
        "the attachment row must survive the trash"
    );
    // While the source is trashed it is hidden from the backlink panel.
    assert!(backlinks::backlinks(&conn, target.node.id).unwrap().is_empty());

    trash::restore_node(&conn, &db_path, &source.node.uid).unwrap();

    // The same rows resolve again after the restore.
    assert_eq!(count("links"), 1);
    assert_eq!(count("attachments"), 1);
    let links = backlinks::backlinks(&conn, target.node.id).unwrap();
    assert_eq!(links.len(), 1);
    assert_eq!(links[0].note_id, source.node.id);
}

/// N65: deleting a folder with `delete_node` and restoring it returns the whole
/// subtree exactly as it was (positions, parents, titles and blocks).
#[test]
fn delete_node_then_restore_round_trips_the_whole_subtree() {
    let (_dir, db_path, conn) = temp_db();
    let root = tree::create_node(&conn, None, "folder", "资料").unwrap();
    let child = tree::create_node(&conn, Some(root.id), "folder", "子目录").unwrap();
    let note = note::create_note(&conn, Some(child.id), "笔记", Some("正文\n\n更多")).unwrap();
    let sibling = note::create_note(&conn, None, "同层", Some("独立")).unwrap();

    let shape = |conn: &Connection| -> Vec<(i64, Option<i64>, String, i64, i32)> {
        tree::list_tree(conn)
            .unwrap()
            .into_iter()
            .map(|entry| {
                (
                    entry.node.id,
                    entry.node.parent_id,
                    entry.node.title,
                    entry.node.sort,
                    entry.depth,
                )
            })
            .collect()
    };
    let before_shape = shape(&conn);
    let before_blocks = db::block::blocks_for_node(&conn, note.node.id).unwrap();
    let before_created = db::get_node(&conn, root.id).unwrap().unwrap().created_at;

    assert!(tree::delete_node(&conn, &db_path, root.id).unwrap());

    // Every row of the subtree is still there, marked deleted; the sibling is
    // unaffected and remains visible.
    for id in [root.id, child.id, note.node.id] {
        assert!(
            db::get_node(&conn, id).unwrap().unwrap().deleted,
            "node {id} must be soft-deleted, not removed"
        );
    }
    assert_eq!(visible_ids(&conn), vec![sibling.node.id]);

    let restored = trash::restore_node(&conn, &db_path, &root.uid).unwrap();
    assert_eq!(restored.id, root.id);
    assert_eq!(restored.parent_id, None);
    assert_eq!(restored.title, "资料");
    assert_eq!(restored.created_at, before_created);
    assert!(!restored.deleted);

    // The whole tree is back in the same order, at the same depths, with the
    // same bodies.
    assert_eq!(shape(&conn), before_shape);
    assert_eq!(
        db::block::blocks_for_node(&conn, note.node.id).unwrap(),
        before_blocks
    );
    assert!(trash::list_trash(&db_path).unwrap().is_empty());
}

/// A delete-then-restore round trip through the public delete entry point
/// returns the same path, title and body.
#[test]
fn restore_after_delete_node_keeps_content_and_path() {
    let (_dir, db_path, conn) = temp_db();
    let project = tree::create_node(&conn, None, "folder", "项目").unwrap();
    let note = note::create_note(&conn, Some(project.id), "路线图", Some("摘要\n\n详情")).unwrap();
    let before = note::get_note(&conn, note.node.id).unwrap();

    assert!(tree::delete_node(&conn, &db_path, note.node.id).unwrap());
    assert!(trash::list_trash(&db_path)
        .unwrap()
        .iter()
        .any(|entry| entry.uid == note.node.uid));

    let restored = trash::restore_node(&conn, &db_path, &note.node.uid).unwrap();
    assert_eq!(restored.id, note.node.id);
    assert_eq!(restored.parent_id, Some(project.id));
    assert_eq!(restored.title, before.node.title);
    assert_eq!(restored.sort, before.node.sort);
    assert!(!restored.deleted);

    let after = note::get_note(&conn, note.node.id).unwrap();
    assert_eq!(after.blocks, before.blocks);

    let position = tree::list_tree(&conn)
        .unwrap()
        .into_iter()
        .find(|entry| entry.node.id == note.node.id)
        .expect("restored node is in the tree");
    assert_eq!(position.depth, 1);
    assert!(trash::list_trash(&db_path).unwrap().is_empty());
}

/// The retention sweep removes only records older than the window: a 40-day
/// old entry and a fresh one side by side leave exactly the fresh one.
#[test]
fn retention_sweep_purges_only_records_past_the_window() {
    let (_dir, db_path, conn) = temp_db();
    let old = note::create_note(&conn, None, "旧条目", Some("旧内容")).unwrap();
    tree::delete_node(&conn, &db_path, old.node.id).unwrap();
    age_snapshot(&conn, &db_path, &old.node.uid, 40);

    let fresh = note::create_note(&conn, None, "新条目", Some("新内容")).unwrap();
    tree::delete_node(&conn, &db_path, fresh.node.id).unwrap();

    let report = trash::cleanup_expired(&conn, &db_path).unwrap();
    assert_eq!(report.scanned, 2);
    assert_eq!(report.purged, 1);

    let remaining = trash::list_trash(&db_path).unwrap();
    assert_eq!(remaining.len(), 1);
    assert_eq!(remaining[0].uid, fresh.node.uid);

    // Only the expired record's rows were physically removed.
    assert!(db::get_node(&conn, old.node.id).unwrap().is_none());
    assert!(db::block::blocks_for_node(&conn, old.node.id)
        .unwrap()
        .is_empty());
    assert!(db::get_node(&conn, fresh.node.id).unwrap().unwrap().deleted);
}

/// The internal hard delete (the purge's only physical removal) cascades the
/// whole subtree and its blocks.
#[test]
fn hard_delete_node_removes_the_subtree_rows() {
    let (_dir, db_path, conn) = temp_db();
    let folder = tree::create_node(&conn, None, "folder", "资料").unwrap();
    let note = note::create_note(&conn, Some(folder.id), "笔记", Some("正文")).unwrap();
    let _ = &db_path;

    assert!(tree::hard_delete_node(&conn, folder.id).unwrap());

    assert!(db::get_node(&conn, folder.id).unwrap().is_none());
    assert!(db::get_node(&conn, note.node.id).unwrap().is_none());
    assert!(db::block::blocks_for_node(&conn, note.node.id)
        .unwrap()
        .is_empty());
    assert!(!tree::hard_delete_node(&conn, folder.id).unwrap());
}

/* -------------------------------------------------------------------------- */
/* Untrusted uid safety (N21 rework)                                          */
/* -------------------------------------------------------------------------- */

/// A uid imported from frontmatter can contain `..`; it must never make the
/// snapshot escape the trash directory, and it must remain restorable.
#[test]
fn hostile_uid_with_parent_traversal_is_stored_inside_trash() {
    let (dir, db_path, conn) = temp_db();
    let id = insert_raw_node(&conn, "../../config", "攻击");
    let entry = trash::trash_node(&conn, &db_path, id).unwrap();

    // The record keeps the real uid and the row is soft-deleted.
    assert_eq!(entry.uid, "../../config");
    assert!(db::get_node(&conn, id).unwrap().unwrap().deleted);

    // Nothing was written outside `.znotes/trash`: the raw traversal path would
    // have landed at `<vault>/config.toml` (or `<vault>/.znotes/config.toml`).
    assert!(!dir.path().join("config.toml").exists(), "escaped to vault root");
    assert!(
        !dir.path().join(".znotes").join("config.toml").exists(),
        "escaped into .znotes"
    );

    // Exactly one snapshot, safely inside the trash directory, named by hash.
    let snapshot = only_snapshot(&db_path);
    assert!(snapshot.starts_with(trash::trash_dir(&db_path)));
    assert_eq!(
        snapshot.file_name().unwrap().to_str().unwrap().len(),
        HASHED_NAME_LEN
    );

    // It is listed and restores by the real uid.
    assert_eq!(trash::list_trash(&db_path).unwrap().len(), 1);
    let restored = trash::restore_node(&conn, &db_path, "../../config").unwrap();
    assert_eq!(restored.id, id);
    assert!(!restored.deleted);
    assert!(trash_files(&db_path).is_empty());
}

/// A non-ASCII uid used to be writable but unrestorable; it must now round-trip.
#[test]
fn unicode_uid_is_trashed_and_restored() {
    let (_dir, db_path, conn) = temp_db();
    let id = insert_raw_node(&conn, "笔记-😀", "Unicode");
    let entry = trash::trash_node(&conn, &db_path, id).unwrap();
    assert_eq!(entry.uid, "笔记-😀");

    // Stored under a bounded ASCII hash, not the multibyte uid itself.
    let files = trash_files(&db_path);
    assert_eq!(files.len(), 1);
    assert_eq!(
        files[0].file_name().unwrap().to_str().unwrap().len(),
        HASHED_NAME_LEN
    );
    assert!(trash::list_trash(&db_path)
        .unwrap()
        .iter()
        .any(|entry| entry.uid == "笔记-😀"));

    let restored = trash::restore_node(&conn, &db_path, "笔记-😀").unwrap();
    assert_eq!(restored.id, id);
    assert!(!restored.deleted);
    assert!(trash_files(&db_path).is_empty());
}

/// An overlong uid must not blow past filesystem name limits, yet must restore.
#[test]
fn overlong_uid_is_stored_under_a_bounded_name() {
    let (_dir, db_path, conn) = temp_db();
    let long_uid = "a".repeat(300);
    let id = insert_raw_node(&conn, &long_uid, "超长");
    let entry = trash::trash_node(&conn, &db_path, id).unwrap();
    assert_eq!(entry.uid, long_uid);

    let files = trash_files(&db_path);
    assert_eq!(files.len(), 1);
    assert_eq!(
        files[0].file_name().unwrap().to_str().unwrap().len(),
        HASHED_NAME_LEN
    );

    let restored = trash::restore_node(&conn, &db_path, &long_uid).unwrap();
    assert_eq!(restored.id, id);
    assert!(!restored.deleted);
    assert!(trash_files(&db_path).is_empty());
}

/// If marking rows deleted fails after the snapshot is written, the orphan file
/// must be removed so `list_trash` never reports an unrestorable entry (P3-1).
#[test]
fn failed_row_update_leaves_no_orphan_snapshot() {
    let (_dir, db_path, conn) = temp_db();
    let id = insert_raw_node(&conn, "abcdef", "会失败");
    conn.execute_batch(
        "CREATE TRIGGER abort_trash BEFORE UPDATE ON nodes \
         BEGIN SELECT RAISE(ABORT, 'boom'); END;",
    )
    .unwrap();

    let result = trash::trash_node(&conn, &db_path, id);
    assert!(result.is_err(), "the aborted update must surface as an error");
    conn.execute_batch("DROP TRIGGER abort_trash;").unwrap();

    assert!(
        trash_files(&db_path).is_empty(),
        "orphan snapshot left behind after a failed transaction"
    );
    assert!(!db::get_node(&conn, id).unwrap().unwrap().deleted);
}

/// Snapshots written before names were hashed (`<uid>.toml`) still restore, and
/// the consumed legacy file is deleted.
#[test]
fn legacy_uid_named_snapshot_still_restores() {
    let (_dir, db_path, conn) = temp_db();
    let note = note::create_note(&conn, None, "旧格式", Some("旧正文")).unwrap();
    let entry = trash::trash_node(&conn, &db_path, note.node.id).unwrap();

    // Rewrite the hashed snapshot to the pre-rework `<uid>.toml` name.
    let hashed = only_snapshot(&db_path);
    let legacy = trash::trash_dir(&db_path).join(format!("{}.toml", entry.uid));
    fs::rename(&hashed, &legacy).unwrap();
    assert_eq!(trash_files(&db_path), vec![legacy.clone()]);

    let restored = trash::restore_node(&conn, &db_path, &entry.uid).unwrap();
    assert_eq!(restored.id, note.node.id);
    assert!(trash_files(&db_path).is_empty());
}


/* -------------------------------------------------------------------------- */
/* Manual permanent delete (purge_entry)                                       */
/* -------------------------------------------------------------------------- */

/// Purging one entry removes its rows and snapshot without touching other
/// trashed items, regardless of the retention window.
#[test]
fn purge_entry_physically_removes_one_item_and_leaves_siblings() {
    let (_dir, db_path, conn) = temp_db();
    let folder = tree::create_node(&conn, None, "folder", "资料").unwrap();
    let child = note::create_note(&conn, Some(folder.id), "子笔记", Some("正文")).unwrap();
    let other = note::create_note(&conn, None, "保留项", Some("还在")).unwrap();

    tree::delete_node(&conn, &db_path, folder.id).unwrap();
    tree::delete_node(&conn, &db_path, other.node.id).unwrap();
    assert_eq!(trash::list_trash(&db_path).unwrap().len(), 2);

    let report = trash::purge_entry(&conn, &db_path, &folder.uid).unwrap();
    assert_eq!(report.scanned, 1);
    assert_eq!(report.purged, 1);

    // The folder, its child note and their blocks are physically gone.
    assert!(db::get_node(&conn, folder.id).unwrap().is_none());
    assert!(db::get_node(&conn, child.node.id).unwrap().is_none());
    assert!(db::block::blocks_for_node(&conn, child.node.id)
        .unwrap()
        .is_empty());
    // The other trashed item is still restorable and still listed.
    let remaining = trash::list_trash(&db_path).unwrap();
    assert_eq!(remaining.len(), 1);
    assert_eq!(remaining[0].uid, other.node.uid);
    assert_eq!(trash_files(&db_path).len(), 1);
    trash::restore_node(&conn, &db_path, &other.node.uid).unwrap();
    assert!(db::get_node(&conn, other.node.id).unwrap().unwrap().deleted == false);
}

/// A fresh entry (inside the 30-day window) can be purged manually, and a
/// second purge of the same uid reports NotFound.
#[test]
fn purge_entry_ignores_retention_and_is_not_found_afterwards() {
    let (_dir, db_path, conn) = temp_db();
    let note = note::create_note(&conn, None, "刚删的", Some("内容")).unwrap();
    tree::delete_node(&conn, &db_path, note.node.id).unwrap();

    // Retention sweep would keep it: it is brand new.
    let sweep = trash::cleanup_expired(&conn, &db_path).unwrap();
    assert_eq!(sweep.purged, 0);

    trash::purge_entry(&conn, &db_path, &note.node.uid).unwrap();
    assert!(db::get_node(&conn, note.node.id).unwrap().is_none());
    assert!(trash::list_trash(&db_path).unwrap().is_empty());
    assert!(trash_files(&db_path).is_empty());

    let again = trash::purge_entry(&conn, &db_path, &note.node.uid);
    assert!(matches!(again, Err(trash::TrashError::NotFound(_))));
    let empty = trash::purge_entry(&conn, &db_path, "   ");
    assert!(matches!(empty, Err(trash::TrashError::Invalid(_))));
    let unknown = trash::purge_entry(&conn, &db_path, "no-such-uid");
    assert!(matches!(unknown, Err(trash::TrashError::NotFound(_))));
}

/// A legacy `<uid>.toml` snapshot is purged through the legacy path as well.
#[test]
fn purge_entry_handles_legacy_snapshot_names() {
    let (_dir, db_path, conn) = temp_db();
    let note = note::create_note(&conn, None, "旧格式", Some("旧正文")).unwrap();
    let entry = trash::trash_node(&conn, &db_path, note.node.id).unwrap();
    let hashed = only_snapshot(&db_path);
    let legacy = trash::trash_dir(&db_path).join(format!("{}.toml", entry.uid));
    fs::rename(&hashed, &legacy).unwrap();

    trash::purge_entry(&conn, &db_path, &entry.uid).unwrap();
    assert!(db::get_node(&conn, note.node.id).unwrap().is_none());
    assert!(trash_files(&db_path).is_empty());
}
