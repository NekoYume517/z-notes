//! Integration tests for the default folder (`默认`) rules.
//!
//! Notes always live inside a folder: `adopt_root_notes` creates the root
//! `默认` folder when missing and moves every legacy root-level note (trashed
//! rows included) into it, preserving order. Restoring a note whose parent is
//! gone also lands in `默认`.

use rusqlite::Connection;
use tempfile::tempdir;
use znotes_core::db;
use znotes_core::default_folder::{self, DEFAULT_FOLDER_TITLE};
use znotes_core::note;
use znotes_core::trash;
use znotes_core::tree;

fn temp_db() -> (tempfile::TempDir, std::path::PathBuf, Connection) {
    let dir = tempdir().unwrap();
    let db_path = dir.path().join(".znotes").join("index.db");
    let conn = db::open_db(&db_path).unwrap();
    (dir, db_path, conn)
}

#[test]
fn adopt_moves_root_notes_into_the_created_default_folder() {
    let (_dir, _db, conn) = temp_db();
    let projects = tree::create_node(&conn, None, "folder", "项目").unwrap();
    let first = note::create_note(&conn, None, "第一", Some("a")).unwrap();
    let nested = note::create_note(&conn, Some(projects.id), "文件夹里的", Some("b")).unwrap();
    let second = note::create_note(&conn, None, "第二", Some("c")).unwrap();

    let moved = default_folder::adopt_root_notes(&conn).unwrap();
    assert_eq!(moved, 2);

    let folder = default_folder::find_default_folder(&conn)
        .unwrap()
        .expect("default folder exists");
    assert_eq!(folder.title, DEFAULT_FOLDER_TITLE);
    assert_eq!(folder.parent_id, None);
    assert_eq!(folder.node_type, "folder");

    let first = note::get_note(&conn, first.node.id).unwrap();
    let second = note::get_note(&conn, second.node.id).unwrap();
    let nested = note::get_note(&conn, nested.node.id).unwrap();
    assert_eq!(first.node.parent_id, Some(folder.id));
    assert_eq!(second.node.parent_id, Some(folder.id));
    assert!(first.node.sort < second.node.sort, "relative order is kept");
    assert_eq!(nested.node.parent_id, Some(projects.id));
    assert_eq!(projects.parent_id, None);
}

#[test]
fn adopt_is_idempotent_and_reuses_an_existing_default_folder() {
    let (_dir, _db, conn) = temp_db();
    let default = tree::create_node(&conn, None, "folder", DEFAULT_FOLDER_TITLE).unwrap();
    let existing = note::create_note(&conn, Some(default.id), "已有", None).unwrap();
    let root = note::create_note(&conn, None, "根目录旧笔记", None).unwrap();

    assert_eq!(default_folder::adopt_root_notes(&conn).unwrap(), 1);
    assert_eq!(default_folder::adopt_root_notes(&conn).unwrap(), 0);

    let folders: Vec<_> = tree::list_tree(&conn)
        .unwrap()
        .into_iter()
        .filter(|entry| entry.node.node_type == "folder" && entry.node.parent_id.is_none())
        .collect();
    assert_eq!(folders.len(), 1);
    assert_eq!(folders[0].node.id, default.id);

    let existing = note::get_note(&conn, existing.node.id).unwrap();
    let root = note::get_note(&conn, root.node.id).unwrap();
    assert_eq!(existing.node.parent_id, Some(default.id));
    assert_eq!(root.node.parent_id, Some(default.id));
    assert!(existing.node.sort < root.node.sort, "existing notes lead");
}

#[test]
fn adopt_moves_trashed_root_notes_and_restore_lands_in_default() {
    let (_dir, db_path, conn) = temp_db();
    let legacy = note::create_note(&conn, None, "回收站里的根笔记", Some("正文")).unwrap();
    trash::trash_node(&conn, &db_path, legacy.node.id).unwrap();

    assert_eq!(default_folder::adopt_root_notes(&conn).unwrap(), 1);
    let folder = default_folder::find_default_folder(&conn).unwrap().unwrap();
    let trashed = db::get_node(&conn, legacy.node.id).unwrap().unwrap();
    assert_eq!(trashed.parent_id, Some(folder.id));

    let restored = trash::restore_node(&conn, &db_path, &legacy.node.uid).unwrap();
    assert_eq!(restored.parent_id, Some(folder.id));
    assert!(!restored.deleted);
}

#[test]
fn restoring_a_note_whose_parent_is_gone_lands_in_default() {
    let (_dir, db_path, conn) = temp_db();
    let project = tree::create_node(&conn, None, "folder", "临时项目").unwrap();
    let note = note::create_note(&conn, Some(project.id), "笔记", Some("内容")).unwrap();
    trash::trash_node(&conn, &db_path, note.node.id).unwrap();
    conn.execute("UPDATE nodes SET deleted = 1 WHERE id = ?1", [project.id])
        .unwrap();

    let restored = trash::restore_node(&conn, &db_path, &note.node.uid).unwrap();
    let folder = default_folder::find_default_folder(&conn).unwrap().unwrap();
    assert_eq!(restored.parent_id, Some(folder.id));
}

#[test]
fn adopt_creates_the_default_folder_even_without_root_notes() {
    let (_dir, _db, conn) = temp_db();
    assert_eq!(default_folder::adopt_root_notes(&conn).unwrap(), 0);
    let folder = default_folder::find_default_folder(&conn).unwrap().unwrap();
    assert_eq!(folder.title, DEFAULT_FOLDER_TITLE);
    assert_eq!(default_folder::adopt_root_notes(&conn).unwrap(), 0);
}
