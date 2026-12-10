//! Integration tests for daily notes and the capture inbox folder (N26).
//!
//! Every test runs against a freshly migrated, file-backed database so WAL and
//! foreign-key settings match production, exactly like `tree_crud.rs`.

use rusqlite::Connection;
use tempfile::tempdir;
use znotes_core::daily::{ensure_daily_note, ensure_inbox_folder};
use znotes_core::db::open_db;
use znotes_core::tree::{self, TreeError};

fn temp_db() -> (tempfile::TempDir, Connection) {
    let dir = tempdir().unwrap();
    let conn = open_db(dir.path().join(".znotes").join("index.db")).unwrap();
    (dir, conn)
}

#[test]
fn creates_the_daily_note_on_first_open() {
    let (_dir, conn) = temp_db();

    let note = ensure_daily_note(&conn, "2026-12-11", "inbox").unwrap();
    assert_eq!(note.node.title, "2026-12-11");
    assert_eq!(note.node.node_type, "note");
    // The note is stored under the inbox folder, which is created on demand.
    let folder = ensure_inbox_folder(&conn, "inbox").unwrap();
    assert_eq!(note.node.parent_id, Some(folder));
    // A newly created daily note starts empty (one blank paragraph block).
    assert_eq!(note.blocks.len(), 1);
    assert_eq!(note.blocks[0].content, "");
}

#[test]
fn reuses_the_same_note_when_opened_again_on_the_same_day() {
    let (_dir, conn) = temp_db();

    let first = ensure_daily_note(&conn, "2026-12-11", "inbox").unwrap();
    let second = ensure_daily_note(&conn, "2026-12-11", "inbox").unwrap();

    assert_eq!(first.node.id, second.node.id, "same day reuses one note");
    // Exactly one note titled the date exists in the whole vault.
    let count: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM nodes WHERE type = 'note' AND title = '2026-12-11'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(count, 1);
}

#[test]
fn creates_a_new_note_on_a_different_day() {
    let (_dir, conn) = temp_db();

    let day_one = ensure_daily_note(&conn, "2026-12-11", "inbox").unwrap();
    let day_two = ensure_daily_note(&conn, "2026-12-12", "inbox").unwrap();

    assert_ne!(day_one.node.id, day_two.node.id);
    assert_eq!(day_one.node.title, "2026-12-11");
    assert_eq!(day_two.node.title, "2026-12-12");
    // Both live under the one shared inbox folder.
    assert_eq!(day_one.node.parent_id, day_two.node.parent_id);
}

#[test]
fn inbox_folder_is_created_once_and_reused() {
    let (_dir, conn) = temp_db();

    let first = ensure_inbox_folder(&conn, "inbox").unwrap();
    let second = ensure_inbox_folder(&conn, "inbox").unwrap();
    assert_eq!(first, second);

    let folders: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM nodes WHERE parent_id IS NULL AND type = 'folder' AND title = 'inbox'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(folders, 1);

    // The folder shows up at the tree root, alongside any notes.
    let entries = tree::list_tree(&conn).unwrap();
    assert!(entries.iter().any(|entry| entry.node.id == first && entry.depth == 0));
}

#[test]
fn blank_inbox_dir_falls_back_to_the_default_folder() {
    let (_dir, conn) = temp_db();

    let note = ensure_daily_note(&conn, "2026-12-11", "   ").unwrap();
    let folder = ensure_inbox_folder(&conn, "inbox").unwrap();
    assert_eq!(note.node.parent_id, Some(folder));
}

#[test]
fn rejects_a_malformed_date() {
    let (_dir, conn) = temp_db();

    let error = ensure_daily_note(&conn, "2026-12", "inbox").unwrap_err();
    assert!(matches!(error, TreeError::Invalid(_)), "got {error:?}");
    // Nothing was written for the rejected call.
    let nodes: i64 = conn
        .query_row("SELECT COUNT(*) FROM nodes", [], |row| row.get(0))
        .unwrap();
    assert_eq!(nodes, 0);
}

#[test]
fn a_deleted_daily_note_is_recreated() {
    let (_dir, conn) = temp_db();
    let db_path = _dir.path().join(".znotes").join("index.db");

    let note = ensure_daily_note(&conn, "2026-12-11", "inbox").unwrap();
    tree::delete_node(&conn, &db_path, note.node.id).unwrap();

    let recreated = ensure_daily_note(&conn, "2026-12-11", "inbox").unwrap();
    assert_ne!(recreated.node.id, note.node.id, "a trashed note is not reused");
}