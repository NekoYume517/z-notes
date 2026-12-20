//! Integration tests for the storage usage breakdown (`storage_usage`).
//!
//! Covers the settings "存储" page contract: note text bytes, unique
//! attachment bytes grouped into `text` / `image` / `video` / `file`, the
//! detailed five-kind attachment breakdown, recursive roll-up per root folder,
//! shared-blob de-duplication, the recycle-bin bucket and the empty vault.

use std::path::PathBuf;

use rusqlite::Connection;
use tempfile::tempdir;

use znotes_core::attachments::import_attachment;
use znotes_core::db::open_db;
use znotes_core::note;
use znotes_core::storage_usage::{storage_usage, STORAGE_TYPE_KINDS};
use znotes_core::tree;

struct Fixture {
    _dir: tempfile::TempDir,
    vault: PathBuf,
    db_path: PathBuf,
    conn: Connection,
}

fn fixture() -> Fixture {
    let dir = tempdir().unwrap();
    let vault = dir.path().to_path_buf();
    let db_path = vault.join(".znotes").join("index.db");
    let conn = open_db(&db_path).unwrap();
    Fixture {
        _dir: dir,
        vault,
        db_path,
        conn,
    }
}

fn import(fx: &Fixture, note_id: i64, name: &str, bytes: &[u8]) {
    import_attachment(&fx.conn, &fx.vault, note_id, "notes", name, bytes).unwrap();
}

#[test]
fn empty_vault_reports_zeroed_totals_and_four_type_buckets() {
    let fx = fixture();
    let usage = storage_usage(&fx.conn).unwrap();
    assert_eq!(usage.total_bytes, 0);
    assert_eq!(usage.note_bytes, 0);
    assert_eq!(usage.attachment_bytes, 0);
    assert_eq!(usage.note_count, 0);
    assert_eq!(usage.attachment_count, 0);
    assert_eq!(usage.attachment_file_count, 0);
    assert!(usage.by_folder.is_empty());
    assert!(usage.attachment_kinds.is_empty());
    let kinds: Vec<&str> = usage.by_type.iter().map(|entry| entry.kind.as_str()).collect();
    assert_eq!(kinds, STORAGE_TYPE_KINDS.to_vec());
    assert!(usage.by_type.iter().all(|entry| entry.bytes == 0 && entry.count == 0));
}

#[test]
fn rolls_up_nested_folders_and_classifies_every_attachment_kind() {
    let fx = fixture();

    let work = tree::create_node(&fx.conn, None, "folder", "工作").unwrap();
    let nested = tree::create_node(&fx.conn, Some(work.id), "folder", "2026").unwrap();
    let default = tree::create_node(&fx.conn, None, "folder", "默认").unwrap();

    // 计划: 6-byte title + 6-byte body = 12 text bytes.
    let plan = note::create_note(&fx.conn, Some(nested.id), "计划", Some("你好")).unwrap();
    // 日记: 6-byte title + 3-byte body = 9 text bytes.
    let diary = note::create_note(&fx.conn, Some(default.id), "日记", Some("abc")).unwrap();

    import(&fx, plan.node.id, "a.png", b"0123456789"); // image 10
    import(&fx, plan.node.id, "b.mp4", b"01234567890123456789"); // video 20
    import(&fx, diary.node.id, "c.pdf", &vec![b'p'; 30]); // file (pdf) 30
    import(&fx, diary.node.id, "d.mp3", &vec![b'a'; 40]); // file (audio) 40
    import(&fx, diary.node.id, "e.zip", &vec![b'z'; 50]); // file (generic) 50
    // Same payload as e.zip referenced from another folder: a second row, but
    // the bytes stay charged once (to the folder that referenced it first).
    import(&fx, plan.node.id, "copy.zip", &vec![b'z'; 50]);

    let usage = storage_usage(&fx.conn).unwrap();

    assert_eq!(usage.note_count, 2);
    assert_eq!(usage.note_bytes, 12 + 9);
    assert_eq!(usage.attachment_count, 6, "references include the duplicate row");
    assert_eq!(usage.attachment_file_count, 5, "distinct payloads");
    assert_eq!(usage.attachment_bytes, 10 + 20 + 30 + 40 + 50);
    assert_eq!(usage.total_bytes, 21 + 150);

    let by_type: Vec<(&str, u64, u32)> = usage
        .by_type
        .iter()
        .map(|entry| (entry.kind.as_str(), entry.bytes, entry.count))
        .collect();
    assert_eq!(
        by_type,
        vec![
            ("text", 21, 2),
            ("image", 10, 1),
            ("video", 20, 1),
            ("file", 120, 4),
        ],
        "audio/PDF/generic files fold into the `file` bucket"
    );

    let kinds: Vec<(&str, u64, u32)> = usage
        .attachment_kinds
        .iter()
        .map(|entry| (entry.kind.as_str(), entry.bytes, entry.count))
        .collect();
    assert_eq!(
        kinds,
        vec![
            ("image", 10, 1),
            ("pdf", 30, 1),
            ("audio", 40, 1),
            ("video", 20, 1),
            ("file", 50, 2),
        ]
    );

    // Largest folder first; the nested note belongs to the root `工作` bucket.
    let folders: Vec<(&str, u64, u32, u32)> = usage
        .by_folder
        .iter()
        .map(|folder| (folder.title.as_str(), folder.bytes, folder.note_count, folder.attachment_count))
        .collect();
    assert_eq!(
        folders,
        vec![("默认", 129, 1, 3), ("工作", 42, 1, 3)]
    );
    let work_bucket = usage.by_folder.iter().find(|folder| folder.title == "工作").unwrap();
    let work_types: Vec<(&str, u64)> = work_bucket
        .bytes_by_type
        .iter()
        .map(|entry| (entry.kind.as_str(), entry.bytes))
        .collect();
    assert_eq!(
        work_types,
        vec![("text", 12), ("image", 10), ("video", 20), ("file", 0)]
    );
    let folder_bytes: u64 = usage.by_folder.iter().map(|folder| folder.bytes).sum();
    assert_eq!(folder_bytes, usage.total_bytes, "folder totals add up to the global total");
}

#[test]
fn moves_soft_deleted_rows_into_the_recycle_bin_bucket() {
    let fx = fixture();
    let folder = tree::create_node(&fx.conn, None, "folder", "项目").unwrap();
    let keep = note::create_note(&fx.conn, Some(folder.id), "保留", Some("12345")).unwrap();
    let trash = note::create_note(&fx.conn, Some(folder.id), "删除", Some("abcdef")).unwrap();
    import(&fx, keep.node.id, "k.png", b"keep");
    import(&fx, trash.node.id, "t.png", b"trash-bytes");

    tree::delete_node(&fx.conn, &fx.db_path, trash.node.id).unwrap();

    let usage = storage_usage(&fx.conn).unwrap();
    assert_eq!(usage.note_count, 2, "trashed notes still occupy storage");
    assert_eq!(usage.note_bytes, (6 + 5) + (6 + 6));
    assert_eq!(usage.attachment_bytes, 4 + 11);
    let titles: Vec<&str> = usage.by_folder.iter().map(|folder| folder.title.as_str()).collect();
    assert_eq!(titles, vec!["回收站", "项目"]);
    let bin = usage.by_folder.iter().find(|folder| folder.title == "回收站").unwrap();
    assert_eq!(bin.bytes, (6 + 6) + 11);
    assert_eq!(bin.note_count, 1);
    assert_eq!(bin.attachment_count, 1);
    let active = usage.by_folder.iter().find(|folder| folder.title == "项目").unwrap();
    assert_eq!(active.bytes, (6 + 5) + 4);
    assert_eq!(active.note_count, 1);
}

#[test]
fn blank_folder_titles_fall_back_and_empty_folders_are_omitted() {
    let fx = fixture();
    let unnamed = tree::create_node(&fx.conn, None, "folder", "   ").unwrap();
    let empty = tree::create_node(&fx.conn, None, "folder", "空文件夹").unwrap();
    let note = note::create_note(&fx.conn, Some(unnamed.id), "笔记", None).unwrap();
    let _ = (empty, note);

    let usage = storage_usage(&fx.conn).unwrap();
    let titles: Vec<&str> = usage.by_folder.iter().map(|folder| folder.title.as_str()).collect();
    assert_eq!(titles, vec!["未命名"]);
    assert_eq!(usage.by_folder[0].note_count, 1);
}
