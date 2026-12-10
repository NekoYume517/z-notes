//! Large-note index truncation (N59).
//!
//! docs/ARCHITECTURE.md §3.3: a body above 5 MB only indexes its first 256 KB
//! of text; the title is always indexed in full. These tests drive the real
//! schema (migration triggers, FTS5 mirrors, search routing) so the guard is
//! proven end to end, not just as a SQL string.
//!
//! They also pin the two properties that make the guard safe:
//!
//! * the *stored* block content is never truncated (only the index is);
//! * bodies below 5 MB stay fully searchable — the cap is not applied to
//!   merely-large notes.
//!
//! The prefix helpers themselves are unit-tested next to the implementation in
//! `src/index/body.rs`; here the markers are placed just inside and just
//! outside the 256 KB window.

use std::sync::{Arc, Barrier};
use std::thread;

use rusqlite::Connection;
use tempfile::tempdir;
use znotes_core::db::block::BlockInput;
use znotes_core::db::open_db;
use znotes_core::index::body::{indexable_body, INDEXED_BODY_PREFIX_BYTES, OVERSIZED_BODY_BYTES};
use znotes_core::recovery;
use znotes_core::search::{self, MatchKind};
use znotes_core::{note, TreeError};

/* -------------------------------------------------------------------------- */
/* Fixtures                                                                    */
/* -------------------------------------------------------------------------- */

fn temp_db() -> (tempfile::TempDir, Connection) {
    let dir = tempdir().unwrap();
    let conn = open_db(dir.path().join(".znotes").join("index.db")).unwrap();
    (dir, conn)
}

/// A body larger than the 5 MB guard with unique markers:
///
/// * `head` in the first few bytes (inside the indexed prefix);
/// * `beyond` at roughly 400 KB (outside the 256 KB prefix);
/// * `tail` at the very end.
fn huge_body(head: &str, beyond: &str, tail: &str, filler: &str) -> String {
    let mut body = String::with_capacity(OVERSIZED_BODY_BYTES + 1024 * 1024);
    body.push_str(head);
    body.push(' ');
    while body.len() < 400 * 1024 {
        body.push_str(filler);
        body.push(' ');
    }
    body.push_str(beyond);
    body.push(' ');
    while body.len() < OVERSIZED_BODY_BYTES + 512 * 1024 {
        body.push_str(filler);
        body.push(' ');
    }
    body.push_str(tail);
    body
}

fn hit_ids(page: &search::SearchPage) -> Vec<i64> {
    page.hits.iter().map(|hit| hit.node_id).collect()
}

/* -------------------------------------------------------------------------- */
/* Index truncation                                                            */
/* -------------------------------------------------------------------------- */

#[test]
fn oversized_body_indexes_only_the_first_256kb() {
    let (_dir, conn) = temp_db();
    let body = huge_body(
        "headmarker",
        "beyondmarker",
        "tailmarker",
        "ordinary fillerword",
    );
    assert!(body.len() > OVERSIZED_BODY_BYTES);

    let created = note::create_note(&conn, None, "Huge note", Some(&body)).unwrap();
    let note_id = created.node.id;

    // Inside the prefix: searchable, as a body hit.
    let head = search::search(&conn, "headmarker", 10, None).unwrap();
    assert_eq!(hit_ids(&head), vec![note_id]);
    assert_eq!(head.hits[0].matched, MatchKind::Body);

    // Just outside the 256 KB prefix and at the very end: not indexed.
    assert!(
        search::search(&conn, "beyondmarker", 10, None)
            .unwrap()
            .hits
            .is_empty(),
        "content past the 256 KB prefix must not be searchable"
    );
    assert!(
        search::search(&conn, "tailmarker", 10, None)
            .unwrap()
            .hits
            .is_empty(),
        "the tail of a >5 MB body must not be searchable"
    );

    // Title: full-text search still works.
    let title = search::search(&conn, "Huge", 10, None).unwrap();
    assert_eq!(hit_ids(&title), vec![note_id]);
    assert_eq!(title.hits[0].matched, MatchKind::Title);

    // Storage is untouched: only the index was truncated.
    let stored = note::get_note(&conn, note_id).unwrap();
    assert_eq!(stored.blocks.len(), 1);
    assert_eq!(stored.blocks[0].content.len(), body.len());
    assert!(stored.blocks[0].content.ends_with("tailmarker"));
}

#[test]
fn titles_are_never_truncated() {
    let (_dir, conn) = temp_db();
    // A long title with a unique term at the end, on an oversized body.
    let title = format!("{} TailTitleTerm", "long title segment ".repeat(40));
    let body = huge_body("bodyhead", "bodybeyond", "bodytail", "fillerword");
    let created = note::create_note(&conn, None, &title, Some(&body)).unwrap();

    let page = search::search(&conn, "TailTitleTerm", 10, None).unwrap();
    assert_eq!(hit_ids(&page), vec![created.node.id]);
    assert_eq!(page.hits[0].matched, MatchKind::Title);
}

#[test]
fn bodies_below_the_guard_stay_fully_indexed() {
    let (_dir, conn) = temp_db();
    // ~1.5 MB: above the 1 MB prompt, below the 5 MB index guard.
    let mut body = String::from("firstmarker ");
    while body.len() < 1_500 * 1024 {
        body.push_str("ordinary fillerword ");
    }
    body.push_str("lastmarker");

    let created = note::create_note(&conn, None, "Medium note", Some(&body)).unwrap();
    assert_eq!(
        hit_ids(&search::search(&conn, "firstmarker", 10, None).unwrap()),
        vec![created.node.id]
    );
    assert_eq!(
        hit_ids(&search::search(&conn, "lastmarker", 10, None).unwrap()),
        vec![created.node.id],
        "a body under 5 MB must stay fully searchable"
    );
}

#[test]
fn save_note_applies_the_same_truncation() {
    let (_dir, conn) = temp_db();
    let created = note::create_note(&conn, None, "Saved huge note", Some("small")).unwrap();
    let note_id = created.node.id;

    let body = huge_body("savehead", "savebeyond", "savetail", "fillerword");
    let saved = note::save_note(
        &conn,
        note_id,
        &[BlockInput::new(None, "paragraph", 0, body.clone())],
    )
    .unwrap();
    assert_eq!(saved.blocks[0].content.len(), body.len());

    assert_eq!(
        hit_ids(&search::search(&conn, "savehead", 10, None).unwrap()),
        vec![note_id]
    );
    assert!(search::search(&conn, "savebeyond", 10, None)
        .unwrap()
        .hits
        .is_empty());
    assert!(search::search(&conn, "savetail", 10, None)
        .unwrap()
        .hits
        .is_empty());
}

#[test]
fn rewriting_an_oversized_block_keeps_the_index_consistent() {
    let (_dir, conn) = temp_db();
    let created = note::create_note(&conn, None, "Rewritten note", Some("initial")).unwrap();
    let note_id = created.node.id;

    let first = huge_body("firsthead", "firstbeyond", "firsttail", "fillerword");
    note::save_note(
        &conn,
        note_id,
        &[BlockInput::new(None, "paragraph", 0, first)],
    )
    .unwrap();

    // Replacing the body must delete the old prefix tokens and index the new
    // ones; a mismatched FTS delete would corrupt the index here.
    let second = huge_body("secondhead", "secondbeyond", "secondtail", "fillerword");
    note::save_note(
        &conn,
        note_id,
        &[BlockInput::new(None, "paragraph", 0, second)],
    )
    .unwrap();

    assert!(search::search(&conn, "firsthead", 10, None)
        .unwrap()
        .hits
        .is_empty());
    assert_eq!(
        hit_ids(&search::search(&conn, "secondhead", 10, None).unwrap()),
        vec![note_id]
    );
    assert!(search::search(&conn, "secondtail", 10, None)
        .unwrap()
        .hits
        .is_empty());

    // And the database is still usable afterwards.
    let extra = note::create_note(&conn, None, "After rewrite", Some("aftersave marker")).unwrap();
    assert_eq!(
        hit_ids(&search::search(&conn, "aftersave", 10, None).unwrap()),
        vec![extra.node.id]
    );
}

#[test]
fn deleting_a_note_with_truncated_index_removes_its_hits() {
    let (_dir, conn) = temp_db();
    let body = huge_body("deletehead", "deletebeyond", "deletetail", "fillerword");
    let created = note::create_note(&conn, None, "Deletable huge note", Some(&body)).unwrap();

    conn.execute("DELETE FROM nodes WHERE id = ?1", [created.node.id])
        .unwrap();

    assert!(search::search(&conn, "deletehead", 10, None)
        .unwrap()
        .hits
        .is_empty());
    // The delete trigger replayed the prefix, so the index stays consistent.
    let extra = note::create_note(&conn, None, "Still works", Some("stillworks marker")).unwrap();
    assert_eq!(
        hit_ids(&search::search(&conn, "stillworks", 10, None).unwrap()),
        vec![extra.node.id]
    );
}

#[test]
fn cjk_oversized_body_keeps_prefix_bigrams_only() {
    let (_dir, conn) = temp_db();
    // ~6 MB of 3-byte CJK filler; `索引` sits at the start, `引擎` past 400 KB.
    let mut body = String::from("索引开头 ");
    while body.len() < 400 * 1024 {
        body.push_str("填充内容 ");
    }
    body.push_str("引擎中间 ");
    while body.len() < OVERSIZED_BODY_BYTES + 512 * 1024 {
        body.push_str("填充内容 ");
    }
    body.push_str("结尾");

    let created = note::create_note(&conn, None, "中文大文档", Some(&body)).unwrap();

    // Two Han characters route to the bigram index.
    assert_eq!(
        hit_ids(&search::search(&conn, "索引", 10, None).unwrap()),
        vec![created.node.id]
    );
    assert!(
        search::search(&conn, "引擎", 10, None)
            .unwrap()
            .hits
            .is_empty(),
        "CJK terms past the prefix must not be indexed"
    );
    // The title stays searchable through the same bigram path.
    assert_eq!(
        hit_ids(&search::search(&conn, "中文", 10, None).unwrap()),
        vec![created.node.id]
    );
}

/* -------------------------------------------------------------------------- */
/* The real editor save path (recovery::save_note_body)                        */
/* -------------------------------------------------------------------------- */

/// Insert a note row and one small block without going through
/// `note::create_note`, i.e. without installing the N59 guard. This is the
/// state of a vault whose notes were never created from inside the app.
fn seed_note_without_guard(conn: &Connection, title: &str) -> i64 {
    conn.execute(
        "INSERT INTO nodes (uid, parent_id, type, title, sort) \
         VALUES (lower(hex(randomblob(16))), NULL, 'note', ?1, 0)",
        [title],
    )
    .unwrap();
    let note_id = conn.last_insert_rowid();
    conn.execute(
        "INSERT INTO blocks (uid, node_id, parent_block_id, type, sort, content, props) \
         VALUES (lower(hex(randomblob(16))), ?1, NULL, 'paragraph', 0, 'seed body', '{}')",
        [note_id],
    )
    .unwrap();
    note_id
}

#[test]
fn recovery_save_body_applies_the_truncation_guard() {
    let (_dir, conn) = temp_db();
    let note_id = seed_note_without_guard(&conn, "Never created in the app");

    // No `note::create_note` / `note::save_note` runs here: the editor's
    // versioned save is the only write path, and it used to index the whole
    // 6 MB body because the guard was installed only by those other two.
    let body = huge_body(
        "recoveryhead",
        "recoverybeyond",
        "recoverytail",
        "fillerword",
    );
    let outcome = recovery::save_note_body(&conn, note_id, &body, None).unwrap();
    assert!(!outcome.version.is_empty());

    assert_eq!(
        hit_ids(&search::search(&conn, "recoveryhead", 10, None).unwrap()),
        vec![note_id],
        "the prefix of a huge body must be searchable after a recovery save"
    );
    assert!(
        search::search(&conn, "recoverybeyond", 10, None)
            .unwrap()
            .hits
            .is_empty(),
        "content past 256 KB must not be indexed by the real save path"
    );
    assert!(search::search(&conn, "recoverytail", 10, None)
        .unwrap()
        .hits
        .is_empty());

    // The guard must not touch the stored body.
    let stored: String = conn
        .query_row(
            "SELECT content FROM blocks WHERE node_id = ?1",
            [note_id],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(stored.len(), body.len());
    assert!(stored.ends_with("recoverytail"));

    // The truncating triggers are installed exactly once.
    let guards: i64 = conn
        .query_row(
            "SELECT count(*) FROM sqlite_master \
             WHERE type = 'trigger' AND sql LIKE '%znotes_truncating_triggers_v1%'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(guards, 6, "three pairs of truncating triggers");
}

#[test]
fn concurrent_first_calls_install_the_guard_once() {
    let dir = tempdir().unwrap();
    let db_path = dir.path().join(".znotes").join("index.db");

    // A pre-existing oversized row is indexed in full by the migration's old
    // triggers. Both connections below will observe the same missing marker;
    // only the first may replay the full text with an FTS5 `'delete'`.
    {
        let conn = open_db(&db_path).unwrap();
        let note_id = seed_note_without_guard(&conn, "Raced note");
        conn.execute("DELETE FROM blocks WHERE node_id = ?1", [note_id])
            .unwrap();
        let body = huge_body("racehead", "racebeyond", "racetail", "fillerword");
        conn.execute(
            "INSERT INTO blocks (uid, node_id, parent_block_id, type, sort, content, props) \
             VALUES (lower(hex(randomblob(16))), ?1, NULL, 'paragraph', 0, ?2, '{}')",
            rusqlite::params![note_id, body],
        )
        .unwrap();
    }

    let barrier = Arc::new(Barrier::new(2));
    let mut handles = Vec::new();
    for _ in 0..2 {
        let path = db_path.clone();
        let barrier = Arc::clone(&barrier);
        handles.push(thread::spawn(move || {
            let conn = open_db(&path).unwrap();
            barrier.wait();
            znotes_core::index::body::ensure_index_truncation(&conn).unwrap();
        }));
    }
    for handle in handles {
        handle.join().unwrap();
    }

    let conn = open_db(&db_path).unwrap();
    // The first call rewrote the row to its prefix; the second found the
    // marker inside its own IMMEDIATE transaction and replayed nothing.
    assert_eq!(
        hit_ids(&search::search(&conn, "racehead", 10, None).unwrap()).len(),
        1
    );
    assert!(search::search(&conn, "racebeyond", 10, None)
        .unwrap()
        .hits
        .is_empty());
    assert!(search::search(&conn, "racetail", 10, None)
        .unwrap()
        .hits
        .is_empty());

    // The index is still writable and consistent afterwards.
    let extra = note::create_note(&conn, None, "After the race", Some("afterrace marker")).unwrap();
    assert_eq!(
        hit_ids(&search::search(&conn, "afterrace", 10, None).unwrap()),
        vec![extra.node.id]
    );

    // Deleting the rewritten row must replay exactly the indexed prefix.
    conn.execute(
        "DELETE FROM nodes WHERE type = 'note' AND title = 'Raced note'",
        [],
    )
    .unwrap();
    assert!(search::search(&conn, "racehead", 10, None)
        .unwrap()
        .hits
        .is_empty());
}

/* -------------------------------------------------------------------------- */
/* Prefix helper                                                               */
/* -------------------------------------------------------------------------- */

#[test]
fn indexable_body_is_the_whole_body_below_the_guard() {
    let body = "x".repeat(OVERSIZED_BODY_BYTES);
    assert_eq!(indexable_body(&body).len(), body.len());
}

#[test]
fn indexable_body_caps_oversized_ascii_at_256kb_on_a_char_boundary() {
    let body = format!("{}末尾标记", "a".repeat(OVERSIZED_BODY_BYTES + 1));
    let prefix = indexable_body(&body);
    assert_eq!(prefix.len(), INDEXED_BODY_PREFIX_BYTES);
    assert!(body.starts_with(prefix));
}

#[test]
fn command_errors_are_typed() {
    // Sanity: the fixture helpers above rely on `TreeError` conversions.
    let (_dir, conn) = temp_db();
    match note::get_note(&conn, 9_999) {
        Err(TreeError::NotFound(_)) => {}
        other => panic!("expected NotFound, got {other:?}"),
    }
}
