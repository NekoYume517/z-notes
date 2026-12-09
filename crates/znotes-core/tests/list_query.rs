//! Integration tests for the paged note-list query (N9).
//!
//! Each test runs against a freshly migrated, file-backed database so the index
//! and ordering behaviour match production. Timestamps are written explicitly
//! (rather than relying on the clock) so the three sort orders are deterministic
//! regardless of how fast the test machine creates rows.

use rusqlite::Connection;
use tempfile::tempdir;
use znotes_core::db::open_db;
use znotes_core::index::list::{self, ListFilter};
use znotes_core::note::{self, NoteCursor, NoteSort};
use znotes_core::tree;

fn temp_db() -> (tempfile::TempDir, Connection) {
    let dir = tempdir().unwrap();
    let conn = open_db(dir.path().join(".znotes").join("index.db")).unwrap();
    (dir, conn)
}

/// Create five notes with deliberately unsorted titles and explicit, distinct
/// timestamps. Returns their ids in creation order (id 1 … id 5).
///
/// * `updated_at` counts *down* with creation order (1 is newest), so
///   `updated DESC` yields creation order and `updated ASC` reverses it.
/// * `created_at` counts *up* with creation order.
fn seed_notes(conn: &Connection) -> Vec<i64> {
    let titles = ["Gamma", "Alpha", "Epsilon", "Beta", "Delta"];
    let mut ids = Vec::new();
    for index in 0..titles.len() {
        let note = note::create_note(conn, None, titles[index], None).unwrap();
        let created = format!("2026-01-01T00:00:{:02}.000Z", index);
        let updated = format!("2026-01-02T00:00:{:02}.000Z", titles.len() - index);
        conn.execute(
            "UPDATE nodes SET created_at = ?1, updated_at = ?2 WHERE id = ?3",
            rusqlite::params![created, updated, note.node.id],
        )
        .unwrap();
        ids.push(note.node.id);
    }
    ids
}

fn filter(sort: NoteSort, desc: bool) -> ListFilter {
    ListFilter { sort, desc }
}

/// Walk every page for `filter` and return the ids in the order they stream.
fn collect_all(conn: &Connection, filter: &ListFilter, limit: u32, total: u32) -> Vec<i64> {
    let mut ids = Vec::new();
    let mut cursor: Option<NoteCursor> = None;
    loop {
        let page = list::list_notes(conn, filter, cursor.as_ref(), limit).unwrap();
        assert_eq!(page.total, total, "total is reported on every page");
        if page.items.is_empty() {
            break;
        }
        ids.extend(page.items.iter().map(|summary| summary.id));
        match page.next_cursor {
            Some(next) => cursor = Some(next),
            None => break,
        }
    }
    ids
}

#[test]
fn total_counts_only_live_notes() {
    let (_dir, conn) = temp_db();
    let ids = seed_notes(&conn);

    // A folder is a node but not a note, and a soft-deleted note drops out too.
    tree::create_node(&conn, None, "folder", "文件夹").unwrap();
    let doomed = note::create_note(&conn, None, "待删除", None).unwrap();
    conn.execute("UPDATE nodes SET deleted = 1 WHERE id = ?1", [doomed.node.id])
        .unwrap();

    assert_eq!(list::count_notes(&conn).unwrap(), 5);

    let page = list::list_notes(&conn, &filter(NoteSort::Updated, true), None, 120).unwrap();
    assert_eq!(page.total, 5);
    assert_eq!(page.items.len(), 5);
    assert_eq!(page.next_cursor, None);
    assert_eq!(page.items.iter().map(|n| n.id).collect::<Vec<_>>(), ids);
}

#[test]
fn cursor_pagination_walks_every_row_once() {
    let (_dir, conn) = temp_db();
    let ids = seed_notes(&conn);

    // updated DESC is creation order for this fixture.
    let walked = collect_all(&conn, &filter(NoteSort::Updated, true), 2, 5);
    assert_eq!(walked, ids, "paging returns every id exactly once, in order");

    // The first page with limit smaller than the set must advertise a cursor.
    let first = list::list_notes(&conn, &filter(NoteSort::Updated, true), None, 2).unwrap();
    assert_eq!(first.items.len(), 2);
    assert!(first.next_cursor.is_some());

    // And a limit large enough to hold everything ends without a cursor.
    let whole = list::list_notes(&conn, &filter(NoteSort::Updated, true), None, 50).unwrap();
    assert_eq!(whole.items.len(), 5);
    assert_eq!(whole.next_cursor, None);
}

#[test]
fn sorts_by_title_created_and_updated() {
    let (_dir, conn) = temp_db();
    let ids = seed_notes(&conn); // ids = [Gamma, Alpha, Epsilon, Beta, Delta]

    // title ASC: Alpha, Beta, Delta, Epsilon, Gamma
    let by_title = collect_all(&conn, &filter(NoteSort::Title, false), 2, 5);
    assert_eq!(by_title, vec![ids[1], ids[3], ids[4], ids[2], ids[0]]);

    // created ASC follows creation order.
    let by_created = collect_all(&conn, &filter(NoteSort::Created, false), 3, 5);
    assert_eq!(by_created, ids);
    // created DESC reverses it.
    let by_created_desc = collect_all(&conn, &filter(NoteSort::Created, true), 3, 5);
    let mut reversed = ids.clone();
    reversed.reverse();
    assert_eq!(by_created_desc, reversed);

    // updated DESC is creation order (see seed); updated ASC reverses.
    let by_updated = collect_all(&conn, &filter(NoteSort::Updated, true), 2, 5);
    assert_eq!(by_updated, ids);
    let by_updated_asc = collect_all(&conn, &filter(NoteSort::Updated, false), 2, 5);
    assert_eq!(by_updated_asc, reversed);
}

#[test]
fn rejects_out_of_range_limits() {
    let (_dir, conn) = temp_db();
    seed_notes(&conn);

    assert!(list::list_notes(&conn, &filter(NoteSort::Updated, true), None, 0).is_err());
    assert!(list::list_notes(&conn, &filter(NoteSort::Updated, true), None, 10_000).is_err());
}

#[test]
fn default_filter_is_updated_desc_and_page_size_is_120() {
    assert_eq!(ListFilter::default().sort, NoteSort::Updated);
    assert!(ListFilter::default().desc);
    assert_eq!(list::DEFAULT_PAGE_SIZE, 120);
    // The wire spelling parses; an unknown key is rejected.
    assert_eq!(ListFilter::parse("title", false).unwrap().sort, NoteSort::Title);
    assert!(ListFilter::parse("bogus", true).is_err());
}
