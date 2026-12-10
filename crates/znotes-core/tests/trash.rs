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

use std::fs;
use std::path::PathBuf;

use rusqlite::Connection;
use tempfile::tempdir;
use znotes_core::db::{self, open_db};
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

fn snapshot_path(db_path: &PathBuf, uid: &str) -> PathBuf {
    trash::trash_dir(db_path).join(format!("{uid}.toml"))
}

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
    let record = snapshot_path(&db_path, &entry.uid);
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
    assert!(!snapshot_path(&db_path, &note.node.uid).exists());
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
    let entry = trash::trash_node(&conn, &db_path, note.node.id).unwrap();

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
    assert!(!snapshot_path(&db_path, &entry.uid).exists());

    // The startup entry point uses the real clock and keeps a fresh record.
    let fresh = note::create_note(&conn, None, "新笔记", None).unwrap();
    trash::trash_node(&conn, &db_path, fresh.node.id).unwrap();
    let report = trash::cleanup_expired(&conn, &db_path).unwrap();
    assert_eq!(report.scanned, 1);
    assert_eq!(report.purged, 0);
    assert_eq!(trash::list_trash(&db_path).unwrap().len(), 1);
    assert!(db::get_node(&conn, fresh.node.id).unwrap().unwrap().deleted);
}
