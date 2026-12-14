//! Integration tests for the DB-backed tree and note service (N8).
//!
//! Every test runs against a freshly migrated, file-backed database so the WAL
//! and foreign-key settings (and therefore the `ON DELETE CASCADE` behaviour)
//! match production.

use rusqlite::{params, Connection};
use tempfile::tempdir;
use znotes_core::db::open_db;
use znotes_core::note;
use znotes_core::tree::{self, TreeError};

fn temp_db() -> (tempfile::TempDir, Connection) {
    let dir = tempdir().unwrap();
    let conn = open_db(dir.path().join(".znotes").join("index.db")).unwrap();
    (dir, conn)
}

fn count(conn: &Connection, sql: &str, id: i64) -> i64 {
    conn.query_row(sql, [id], |row| row.get(0)).unwrap()
}

#[test]
fn upgrades_legacy_note_chains_without_losing_content() {
    let (_dir, conn) = temp_db();
    let folder = tree::create_node(&conn, None, "folder", "Root").unwrap().id;
    let mut previous = folder;
    for title in ["First", "Second", "Third"] {
        let row = note::create_note(&conn, None, title, Some("kept")).unwrap();
        conn.execute("UPDATE nodes SET parent_id=?1 WHERE id=?2", params![previous, row.node.id]).unwrap();
        previous = row.node.id;
    }
    assert_eq!(tree::repair_note_parents(&conn).unwrap(), 2);
    assert_eq!(tree::repair_note_parents(&conn).unwrap(), 0);
    let tree = tree::list_tree(&conn).unwrap();
    assert_eq!(tree.len(), 4);
    for row in &tree[1..] {
        assert_eq!(row.node.parent_id, Some(folder));
        assert_eq!(row.depth, 1);
        assert_eq!(note::get_note(&conn, row.node.id).unwrap().blocks[0].content, "kept");
    }
}

#[test]
fn each_kind_is_present_on_first_read() {
    use znotes_core::db::node_type::{get_note_type, NOTE_TYPES};
    let (_dir, conn) = temp_db();
    for kind in NOTE_TYPES {
        let created = note::create_typed_note(&conn, None, "New", Some("seed"), kind).unwrap();
        assert_eq!(get_note_type(&conn, created.node.id).unwrap(), kind);
        assert_eq!(created.blocks[0].content, "seed");
    }
}

#[test]
fn notes_cannot_be_parents() {
    let (_dir, conn) = temp_db();
    let leaf = note::create_note(&conn, None, "Leaf", None).unwrap().node.id;
    let folder = tree::create_node(&conn, None, "folder", "Folder").unwrap();
    assert!(matches!(
        note::create_note(&conn, Some(leaf), "Child", None),
        Err(TreeError::Invalid(_))
    ));
    assert!(matches!(
        tree::create_node(&conn, Some(leaf), "folder", "Child"),
        Err(TreeError::Invalid(_))
    ));
    assert!(matches!(
        tree::move_node(&conn, folder.id, Some(leaf)),
        Err(TreeError::Invalid(_))
    ));
    assert_eq!(tree::list_tree(&conn).unwrap().len(), 2);
    assert_eq!(tree::get_node(&conn, folder.id).unwrap().parent_id, None);
}

#[test]
fn builds_an_unbounded_depth_first_tree() {
    let (_dir, conn) = temp_db();

    let a = tree::create_node(&conn, None, "folder", "A").unwrap();
    let root_note = note::create_note(&conn, None, "根笔记", None).unwrap();
    let b = tree::create_node(&conn, Some(a.id), "folder", "B").unwrap();
    let deep = note::create_note(&conn, Some(b.id), "深层笔记", Some("正文")).unwrap();

    // Sibling sorts are appended in creation order.
    assert_eq!(a.sort, 0);
    assert_eq!(root_note.node.sort, 1);
    assert_eq!(b.sort, 0);

    let entries = tree::list_tree(&conn).unwrap();
    let shape: Vec<(String, i32)> = entries
        .iter()
        .map(|entry| (entry.node.title.clone(), entry.depth))
        .collect();
    assert_eq!(
        shape,
        vec![
            ("A".to_string(), 0),
            ("B".to_string(), 1),
            ("深层笔记".to_string(), 2),
            ("根笔记".to_string(), 0),
        ]
    );
    assert_eq!(entries[2].node.id, deep.node.id);
}

#[test]
fn moves_nodes_and_rejects_cycles() {
    let (_dir, conn) = temp_db();
    let a = tree::create_node(&conn, None, "folder", "A").unwrap();
    let b = tree::create_node(&conn, Some(a.id), "folder", "B").unwrap();

    // A node cannot be moved into its own descendant.
    match tree::move_node(&conn, a.id, Some(b.id)) {
        Err(TreeError::Invalid(message)) => assert!(message.contains("descendant")),
        other => panic!("expected Invalid, got {other:?}"),
    }

    // Move B to the root; it is appended after existing roots.
    let moved = tree::move_node(&conn, b.id, None).unwrap();
    assert_eq!(moved.parent_id, None);

    let roots: Vec<i64> = tree::list_tree(&conn)
        .unwrap()
        .into_iter()
        .filter(|entry| entry.depth == 0)
        .map(|entry| entry.node.id)
        .collect();
    assert!(roots.contains(&b.id));
    assert!(roots.contains(&a.id));

    // Moving a node into itself is rejected.
    assert!(matches!(
        tree::move_node(&conn, a.id, Some(a.id)),
        Err(TreeError::Invalid(_))
    ));
}

#[test]
fn reorders_siblings() {
    let (_dir, conn) = temp_db();
    let x = tree::create_node(&conn, None, "folder", "X").unwrap();
    let y = tree::create_node(&conn, None, "folder", "Y").unwrap();
    let z = tree::create_node(&conn, None, "folder", "Z").unwrap();
    assert_eq!((x.sort, y.sort, z.sort), (0, 1, 2));

    let reordered = tree::reorder_node(&conn, z.id, -1).unwrap();
    assert_eq!(reordered.sort, -1);

    let order: Vec<String> = tree::list_tree(&conn)
        .unwrap()
        .into_iter()
        .map(|entry| entry.node.title)
        .collect();
    assert_eq!(order, vec!["Z", "X", "Y"]);
}

/// N44: `delete_node` is a soft delete, so a whole subtree disappears from the
/// visible tree while every row (and block) survives for a restore.
#[test]
fn delete_hides_the_subtree_without_removing_rows() {
    let (dir, conn) = temp_db();
    let db_path = dir.path().join(".znotes").join("index.db");
    let a = tree::create_node(&conn, None, "folder", "A").unwrap();
    let b = tree::create_node(&conn, Some(a.id), "folder", "B").unwrap();
    let deep = note::create_note(&conn, Some(b.id), "深层", Some("要删掉的正文")).unwrap();
    let other = note::create_note(&conn, None, "保留", None).unwrap();

    let nodes_before: i64 = conn
        .query_row("SELECT COUNT(*) FROM nodes", [], |row| row.get(0))
        .unwrap();
    assert_eq!(nodes_before, 4);

    assert!(tree::delete_node(&conn, &db_path, a.id).unwrap());

    // A, B and the deep note are marked deleted; the unrelated note survives.
    assert_eq!(
        count(
            &conn,
            "SELECT COUNT(*) FROM nodes WHERE id = ?1 AND deleted = 1",
            a.id
        ),
        1
    );
    assert_eq!(
        count(
            &conn,
            "SELECT COUNT(*) FROM nodes WHERE id = ?1 AND deleted = 1",
            b.id
        ),
        1
    );
    assert_eq!(
        count(
            &conn,
            "SELECT COUNT(*) FROM nodes WHERE id = ?1 AND deleted = 1",
            deep.node.id
        ),
        1
    );
    assert_eq!(
        count(
            &conn,
            "SELECT COUNT(*) FROM nodes WHERE id = ?1 AND deleted = 0",
            other.node.id
        ),
        1
    );
    // The deep note's block survives for the restore.
    assert_eq!(
        count(
            &conn,
            "SELECT COUNT(*) FROM blocks WHERE node_id = ?1",
            deep.node.id
        ),
        1
    );

    // The visible tree no longer lists the deleted subtree.
    let visible: Vec<i64> = tree::list_tree(&conn)
        .unwrap()
        .into_iter()
        .map(|entry| entry.node.id)
        .collect();
    assert_eq!(visible, vec![other.node.id]);

    // An unknown id reports `false` rather than failing.
    assert!(!tree::delete_node(&conn, &db_path, 999_999).unwrap());
}

#[test]
fn paginates_notes_with_an_exclusive_cursor() {
    let (_dir, conn) = temp_db();
    for index in 1..=5 {
        note::create_note(&conn, None, &format!("n{index}"), None).unwrap();
    }

    // Forward (title ASC), two at a time.
    let mut seen: Vec<String> = Vec::new();
    let mut cursor = None;
    let mut pages = 0;
    loop {
        let page = note::list_notes(
            &conn,
            &note::NoteQuery {
                sort: note::NoteSort::Title,
                desc: false,
                limit: 2,
                cursor: cursor.clone(),
            },
        )
        .unwrap();
        seen.extend(page.notes.iter().map(|summary| summary.title.clone()));
        pages += 1;
        match page.next_cursor {
            Some(next) => {
                assert!(page.has_more);
                cursor = Some(next);
            }
            None => {
                assert!(!page.has_more);
                break;
            }
        }
        assert!(pages < 10, "pagination did not terminate");
    }
    assert_eq!(seen, vec!["n1", "n2", "n3", "n4", "n5"]);
    assert_eq!(pages, 3);

    // Backward (title DESC): the cursor uses `<` and starts at the end.
    let first = note::list_notes(
        &conn,
        &note::NoteQuery {
            sort: note::NoteSort::Title,
            desc: true,
            limit: 2,
            cursor: None,
        },
    )
    .unwrap();
    assert_eq!(
        first.notes.iter().map(|n| n.title.as_str()).collect::<Vec<_>>(),
        vec!["n5", "n4"]
    );
    let second = note::list_notes(
        &conn,
        &note::NoteQuery {
            sort: note::NoteSort::Title,
            desc: true,
            limit: 2,
            cursor: first.next_cursor,
        },
    )
    .unwrap();
    assert_eq!(
        second.notes.iter().map(|n| n.title.as_str()).collect::<Vec<_>>(),
        vec!["n3", "n2"]
    );
}

#[test]
fn sorts_notes_by_updated_and_created() {
    let (_dir, conn) = temp_db();
    let a = note::create_note(&conn, None, "a", None).unwrap();
    let b = note::create_note(&conn, None, "b", None).unwrap();
    let c = note::create_note(&conn, None, "c", None).unwrap();

    // Created order a < b < c; updated order inverted c < b < a.
    let stamp = |node: i64, created: &str, updated: &str| {
        conn.execute(
            "UPDATE nodes SET created_at = ?1, updated_at = ?2 WHERE id = ?3",
            params![created, updated, node],
        )
        .unwrap();
    };
    stamp(a.node.id, "2024-01-01T00:00:00.000Z", "2024-03-01T00:00:00.000Z");
    stamp(b.node.id, "2024-01-02T00:00:00.000Z", "2024-02-01T00:00:00.000Z");
    stamp(c.node.id, "2024-01-03T00:00:00.000Z", "2024-01-15T00:00:00.000Z");

    let titles = |sort: note::NoteSort, desc: bool| -> Vec<String> {
        note::list_notes(
            &conn,
            &note::NoteQuery {
                sort,
                desc,
                limit: 10,
                cursor: None,
            },
        )
        .unwrap()
        .notes
        .into_iter()
        .map(|summary| summary.title)
        .collect()
    };

    assert_eq!(titles(note::NoteSort::Created, false), vec!["a", "b", "c"]);
    assert_eq!(titles(note::NoteSort::Updated, false), vec!["c", "b", "a"]);
    assert_eq!(titles(note::NoteSort::Updated, true), vec!["a", "b", "c"]);
}

#[test]
fn rejects_zero_limit() {
    let (_dir, conn) = temp_db();
    match note::list_notes(
        &conn,
        &note::NoteQuery {
            sort: note::NoteSort::Updated,
            desc: true,
            limit: 0,
            cursor: None,
        },
    ) {
        Err(TreeError::Invalid(message)) => assert!(message.contains("limit")),
        other => panic!("expected Invalid, got {other:?}"),
    }
}

#[test]
fn creates_reads_and_renames_notes_and_nodes() {
    let (_dir, conn) = temp_db();
    let created = note::create_note(&conn, None, "初稿", Some("第一段")).unwrap();
    assert_eq!(created.node.node_type, "note");
    assert_eq!(created.blocks.len(), 1);
    assert_eq!(created.blocks[0].content, "第一段");

    let fetched = note::get_note(&conn, created.node.id).unwrap();
    assert_eq!(fetched.node.title, "初稿");

    let renamed = note::update_note_title(&conn, created.node.id, "改过的标题").unwrap();
    assert_eq!(renamed.node.title, "改过的标题");

    // Renaming a node (folder) works too.
    let folder = tree::create_node(&conn, None, "folder", "旧名").unwrap();
    let renamed_folder = tree::rename_node(&conn, folder.id, "新名").unwrap();
    assert_eq!(renamed_folder.title, "新名");

    // A non-note id is not a note.
    assert!(matches!(
        note::get_note(&conn, folder.id),
        Err(TreeError::NotFound(_))
    ));
}

#[test]
fn updates_created_at_with_validation_and_normalisation() {
    let (_dir, conn) = temp_db();
    let created = note::create_note(&conn, None, "日记", Some("正文")).unwrap();
    // Make sure updated_at can be distinguished from the new created_at.
    conn.execute(
        "UPDATE nodes SET updated_at = '2024-06-01T12:34:56.789Z' WHERE id = ?1",
        [created.node.id],
    )
    .unwrap();
    let before = tree::get_node(&conn, created.node.id).unwrap();
    assert_eq!(before.updated_at, "2024-06-01T12:34:56.789Z");

    // Seconds-only input is normalised to the millisecond form SQLite uses.
    let updated =
        tree::set_node_created_at(&conn, created.node.id, "2023-05-06T07:08:09Z").unwrap();
    assert_eq!(updated.created_at, "2023-05-06T07:08:09.000Z");
    assert_eq!(updated.updated_at, "2024-06-01T12:34:56.789Z");
    assert_eq!(updated.title, "日记");

    // Millisecond input is preserved; leap day and fractional milliseconds
    // in a leap year are accepted.
    let updated =
        tree::set_node_created_at(&conn, created.node.id, "2024-02-29T23:59:59.007Z").unwrap();
    assert_eq!(updated.created_at, "2024-02-29T23:59:59.007Z");
    assert_eq!(updated.updated_at, "2024-06-01T12:34:56.789Z");

    // Existing fields survive and the row persists in the database.
    let fetched = tree::get_node(&conn, created.node.id).unwrap();
    assert_eq!(fetched.created_at, "2024-02-29T23:59:59.007Z");
    assert_eq!(fetched.updated_at, "2024-06-01T12:34:56.789Z");
    assert_eq!(
        note::get_note(&conn, created.node.id).unwrap().blocks[0].content,
        "正文"
    );
    // Folders (tree nodes) work the same way.
    let folder = tree::create_node(&conn, None, "folder", "文件夹").unwrap();
    let folder_updated =
        tree::set_node_created_at(&conn, folder.id, "2020-01-02T03:04:05.006Z").unwrap();
    assert_eq!(folder_updated.created_at, "2020-01-02T03:04:05.006Z");
}

#[test]
fn rejects_malformed_created_at_timestamps() {
    let (_dir, conn) = temp_db();
    let node = tree::create_node(&conn, None, "folder", "A").unwrap();
    let original = node.created_at.clone();
    for invalid in [
        "",
        "not-a-date",
        "2024-01-01",
        "2024-01-01T00:00:00",            // missing Z (not UTC)
        "2024-01-01T00:00:00+00:00",      // numeric offset
        "2024-01-01T00:00:00.000+00:00",  // numeric offset with millis
        "2024-01-01 00:00:00Z",           // space instead of T
        "2024-01-01t00:00:00Z",           // lowercase t
        "2024-01-01T00:00:00z",           // lowercase z
        "2024-01-01T00:00:00.00Z",        // two fractional digits
        "2024-01-01T00:00:00.0000Z",      // four fractional digits
        "2024-01-01T00:00:00.000",        // no Z
        "2024-13-01T00:00:00Z",           // month out of range
        "2024-00-10T00:00:00Z",           // month zero
        "2024-04-31T00:00:00Z",           // April has 30 days
        "2023-02-29T00:00:00Z",           // not a leap year
        "1900-02-29T00:00:00Z",           // century non-leap year
        "2024-02-30T00:00:00Z",           // one past leap day
        "2024-01-00T00:00:00Z",           // day zero
        "0000-01-01T00:00:00Z",           // year zero
        "2024-01-01T24:00:00Z",           // hour out of range
        "2024-01-01T00:60:00Z",           // minute out of range
        "2024-01-01T00:00:60Z",           // second 60 rejected
        "2024-01-01T00:00:0aZ",           // non-digit
        " 2024-01-01T00:00:00Z",          // leading whitespace
        "2024-01-01T00:00:00Z ",          // trailing whitespace
        "２０２４-01-01T00:00:00Z",       // full-width digits
        "2024-01-01T00:00:00.000ZZ",      // trailing garbage
    ] {
        let result = tree::set_node_created_at(&conn, node.id, invalid);
        assert!(
            matches!(result, Err(TreeError::Invalid(_))),
            "expected Invalid for {invalid:?}, got {result:?}"
        );
    }
    // Rejected writes leave the stored timestamp untouched.
    assert_eq!(tree::get_node(&conn, node.id).unwrap().created_at, original);
}

#[test]
fn setting_created_at_rejects_missing_or_trashed_nodes() {
    let (_dir, conn) = temp_db();
    match tree::set_node_created_at(&conn, 9999, "2024-01-01T00:00:00Z") {
        Err(TreeError::NotFound(_)) => {}
        other => panic!("expected NotFound, got {other:?}"),
    }

    let (dir2, conn2) = temp_db();
    let node = tree::create_node(&conn2, None, "folder", "Trashed").unwrap();
    let db_path = dir2.path().join(".znotes").join("index.db");
    tree::delete_node(&conn2, &db_path, node.id).unwrap();
    match tree::set_node_created_at(&conn2, node.id, "2024-01-01T00:00:00Z") {
        Err(TreeError::NotFound(_)) => {}
        other => panic!("expected NotFound for trashed node, got {other:?}"),
    }
}

#[test]
fn created_at_updates_drive_created_sort_order() {
    let (_dir, conn) = temp_db();
    let a = note::create_note(&conn, None, "a", None).unwrap();
    let b = note::create_note(&conn, None, "b", None).unwrap();
    conn.execute(
        "UPDATE nodes SET created_at = '2024-01-01T00:00:00.000Z' WHERE id = ?1",
        [a.node.id],
    )
    .unwrap();
    conn.execute(
        "UPDATE nodes SET created_at = '2024-01-02T00:00:00.000Z' WHERE id = ?1",
        [b.node.id],
    )
    .unwrap();
    tree::set_node_created_at(&conn, b.node.id, "2023-12-31T00:00:00Z").unwrap();
    let titles: Vec<String> = note::list_notes(
        &conn,
        &note::NoteQuery {
            sort: note::NoteSort::Created,
            desc: false,
            limit: 10,
            cursor: None,
        },
    )
    .unwrap()
    .notes
    .into_iter()
    .map(|summary| summary.title)
    .collect();
    assert_eq!(titles, vec!["b", "a"]);
}
