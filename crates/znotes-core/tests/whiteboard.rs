//! Integration tests for the whiteboard layout layer (N35).
//!
//! These run against a freshly migrated, file-backed database so WAL and
//! foreign keys behave exactly as in production, like `daily.rs` / `db_schema.rs`.
//!
//! Covered here:
//! * coordinate round-trips (cards and viewport survive a write/read cycle);
//! * batch saves being atomic and rejecting a duplicate uid;
//! * cascade cleanup of cards/edges when a block is deleted, and the full
//!   cascade when the note itself is purged;
//! * missing blocks: a card whose uid is gone is reported as an orphan and edged
//!   out of the renderable set;
//! * self-link rejection.

use rusqlite::Connection;
use tempfile::tempdir;
use znotes_core::db::whiteboard::{
    self, WhiteboardCard, WhiteboardEdge, WhiteboardError, WhiteboardViewport,
};
use znotes_core::db::{self, open_db};
use znotes_core::note::create_note;

fn temp_db() -> (tempfile::TempDir, Connection) {
    let dir = tempdir().unwrap();
    let conn = open_db(dir.path().join(".znotes").join("index.db")).unwrap();
    (dir, conn)
}

/// Create a note with `count` paragraph blocks, returning `(note_id, block_uids)`.
fn note_with_blocks(conn: &Connection, title: &str, count: usize) -> (i64, Vec<String>) {
    let note = create_note(conn, None, title, Some("body")).unwrap();
    let uids: Vec<String> = (0..count)
        .map(|index| {
            conn.execute(
                "INSERT INTO blocks (uid, node_id, parent_block_id, type, sort, content, props) \
                 VALUES (?1, ?2, NULL, 'paragraph', ?3, ?4, '{}')",
                rusqlite::params![
                    db::new_uid(),
                    note.node.id,
                    index as i64 + 1,
                    format!("block {index}")
                ],
            )
            .unwrap();
            conn.query_row(
                "SELECT uid FROM blocks WHERE id = ?1",
                [conn.last_insert_rowid()],
                |row| row.get::<_, String>(0),
            )
            .unwrap()
        })
        .collect();
    (note.node.id, uids)
}

#[test]
fn card_coordinates_round_trip() {
    let (_dir, conn) = temp_db();
    let (note_id, uids) = note_with_blocks(&conn, "版面", 3);

    let cards = vec![
        WhiteboardCard::sized(&uids[0], -120.5, 44.25, 300.0, 180.0),
        WhiteboardCard::new(&uids[1], 0.0, 0.0),
        WhiteboardCard::new(&uids[2], 12.0, 340.75),
    ];
    whiteboard::save_cards(&conn, note_id, &cards).unwrap();

    let loaded = whiteboard::list_cards(&conn, note_id).unwrap();
    assert_eq!(loaded.len(), 3, "every card is stored once");

    // Cards come back ordered by (y, x, uid), and every coordinate is exact.
    let by_uid = |uid: &str| loaded.iter().find(|c| c.block_uid == uid).cloned().unwrap();
    let first = by_uid(&uids[1]);
    assert_eq!((first.x, first.y), (0.0, 0.0));
    assert_eq!((first.width, first.height), (260.0, 120.0), "default card size");

    let negative = by_uid(&uids[0]);
    assert_eq!((negative.x, negative.y), (-120.5, 44.25));
    assert_eq!((negative.width, negative.height), (300.0, 180.0));

    // A second save overwrites in place instead of duplicating the row.
    whiteboard::upsert_card(
        &conn,
        note_id,
        &WhiteboardCard::sized(&uids[1], 500.0, -30.0, 270.0, 120.0),
    )
    .unwrap();
    let loaded = whiteboard::list_cards(&conn, note_id).unwrap();
    assert_eq!(loaded.len(), 3);
    let moved = loaded.iter().find(|c| c.block_uid == uids[1]).unwrap();
    assert_eq!((moved.x, moved.y), (500.0, -30.0));

    // A batch containing the same uid twice is rejected before writing anything.
    let duplicate = vec![
        WhiteboardCard::new(&uids[0], 1.0, 1.0),
        WhiteboardCard::new(&uids[0], 2.0, 2.0),
    ];
    let error = whiteboard::save_cards(&conn, note_id, &duplicate).unwrap_err();
    assert!(matches!(error, WhiteboardError::Invalid(_)), "got {error:?}");
    let loaded = whiteboard::list_cards(&conn, note_id).unwrap();
    assert_eq!(loaded.len(), 3, "the rejected batch wrote nothing");
}

#[test]
fn viewport_round_trips_and_defaults_when_absent() {
    let (_dir, conn) = temp_db();
    let (note_id, _uids) = note_with_blocks(&conn, "视口", 1);

    // Never saved: a usable default rather than an error.
    let default = whiteboard::get_viewport(&conn, note_id).unwrap();
    assert_eq!(default, WhiteboardViewport::default());

    let viewport = WhiteboardViewport {
        zoom: 1.75,
        pan_x: -430.0,
        pan_y: 96.5,
    };
    whiteboard::save_viewport(&conn, note_id, viewport).unwrap();
    assert_eq!(whiteboard::get_viewport(&conn, note_id).unwrap(), viewport);

    // A later save replaces the previous camera.
    let next = WhiteboardViewport {
        zoom: 0.5,
        pan_x: 0.0,
        pan_y: 0.0,
    };
    whiteboard::save_viewport(&conn, note_id, next).unwrap();
    assert_eq!(whiteboard::get_viewport(&conn, note_id).unwrap(), next);

    // A zero zoom would make screen <-> world undefined.
    let error = whiteboard::save_viewport(
        &conn,
        note_id,
        WhiteboardViewport {
            zoom: 0.0,
            ..next
        },
    )
    .unwrap_err();
    assert!(matches!(error, WhiteboardError::Invalid(_)), "got {error:?}");
}

#[test]
fn self_links_are_rejected_and_duplicate_edges_collapse() {
    let (_dir, conn) = temp_db();
    let (note_id, uids) = note_with_blocks(&conn, "连线", 2);

    let error = whiteboard::add_edge(&conn, note_id, &WhiteboardEdge::new(&uids[0], &uids[0]))
        .unwrap_err();
    assert!(matches!(error, WhiteboardError::Invalid(_)), "got {error:?}");
    assert!(whiteboard::list_edges(&conn, note_id).unwrap().is_empty());

    whiteboard::add_edge(&conn, note_id, &WhiteboardEdge::new(&uids[0], &uids[1])).unwrap();
    // The reverse direction is a distinct edge.
    whiteboard::add_edge(&conn, note_id, &WhiteboardEdge::new(&uids[1], &uids[0])).unwrap();
    assert_eq!(whiteboard::list_edges(&conn, note_id).unwrap().len(), 2);

    // Re-adding the same pair only refreshes the label.
    let labelled = WhiteboardEdge {
        label: Some("解释".into()),
        ..WhiteboardEdge::new(&uids[0], &uids[1])
    };
    whiteboard::add_edge(&conn, note_id, &labelled).unwrap();
    let edges = whiteboard::list_edges(&conn, note_id).unwrap();
    assert_eq!(edges.len(), 2);
    let forward = edges.iter().find(|e| e.from_uid == uids[0]).unwrap();
    assert_eq!(forward.label.as_deref(), Some("解释"));

    assert!(whiteboard::remove_edge(&conn, note_id, &uids[0], &uids[1]).unwrap());
    assert!(!whiteboard::remove_edge(&conn, note_id, &uids[0], &uids[1]).unwrap());
    assert_eq!(whiteboard::list_edges(&conn, note_id).unwrap().len(), 1);
}

#[test]
fn deleting_a_block_removes_its_card_and_touching_edges() {
    let (_dir, conn) = temp_db();
    let (note_id, uids) = note_with_blocks(&conn, "级联", 3);

    for (index, uid) in uids.iter().enumerate() {
        whiteboard::upsert_card(&conn, note_id, &WhiteboardCard::new(uid, index as f64 * 100.0, 0.0))
            .unwrap();
    }
    whiteboard::add_edge(&conn, note_id, &WhiteboardEdge::new(&uids[0], &uids[1])).unwrap();
    whiteboard::add_edge(&conn, note_id, &WhiteboardEdge::new(&uids[1], &uids[2])).unwrap();
    whiteboard::add_edge(&conn, note_id, &WhiteboardEdge::new(&uids[2], &uids[0])).unwrap();

    // Deleting the middle block drops its card and both edges that touch it.
    let removed_edges = whiteboard::delete_card(&conn, note_id, &uids[1]).unwrap();
    assert_eq!(removed_edges, 2);

    let cards = whiteboard::list_cards(&conn, note_id).unwrap();
    assert_eq!(cards.len(), 2);
    assert!(!cards.iter().any(|c| c.block_uid == uids[1]));

    let edges = whiteboard::list_edges(&conn, note_id).unwrap();
    assert_eq!(edges.len(), 1, "only the 2 -> 0 edge survives");
    assert_eq!(edges[0].from_uid, uids[2]);
    assert_eq!(edges[0].to_uid, uids[0]);

    // Deleting a card that is not stored is a no-op, not an error.
    assert_eq!(whiteboard::delete_card(&conn, note_id, &uids[1]).unwrap(), 0);
}

#[test]
fn purging_the_note_cascades_the_whole_whiteboard() {
    let (_dir, conn) = temp_db();
    let (note_id, uids) = note_with_blocks(&conn, "整页删除", 2);
    whiteboard::upsert_card(&conn, note_id, &WhiteboardCard::new(&uids[0], 0.0, 0.0)).unwrap();
    whiteboard::add_edge(&conn, note_id, &WhiteboardEdge::new(&uids[0], &uids[1])).unwrap();
    whiteboard::save_viewport(&conn, note_id, WhiteboardViewport::default()).unwrap();

    // FK cascade on `nodes` must clear all three tables.
    conn.execute("DELETE FROM nodes WHERE id = ?1", [note_id]).unwrap();

    for table in ["whiteboard_cards", "whiteboard_edges", "whiteboard_layouts"] {
        let rows: i64 = conn
            .query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |row| row.get(0))
            .unwrap();
        assert_eq!(rows, 0, "{table} must cascade with the note");
    }
}

#[test]
fn a_missing_block_is_an_orphan_not_a_renderable_card() {
    let (_dir, conn) = temp_db();
    let (note_id, uids) = note_with_blocks(&conn, "缺失块", 2);
    whiteboard::upsert_card(&conn, note_id, &WhiteboardCard::new(&uids[0], 0.0, 0.0)).unwrap();
    whiteboard::upsert_card(&conn, note_id, &WhiteboardCard::new(&uids[1], 100.0, 0.0)).unwrap();
    whiteboard::add_edge(&conn, note_id, &WhiteboardEdge::new(&uids[0], &uids[1])).unwrap();

    // A note save replaces block rows; simulate one dropped block by deleting
    // the row directly (the uid no longer exists in the note).
    conn.execute("DELETE FROM blocks WHERE uid = ?1", [&uids[1]])
        .unwrap();

    let layout = whiteboard::load_layout(&conn, note_id).unwrap();
    assert_eq!(layout.cards.len(), 1, "only the surviving block renders");
    assert_eq!(layout.cards[0].block_uid, uids[0]);
    assert_eq!(layout.orphans, vec![uids[1].clone()]);
    assert!(
        layout.edges.is_empty(),
        "an edge to a missing block cannot be drawn"
    );

    // The orphan row is kept (an undo can bring the block back) ...
    assert_eq!(whiteboard::list_cards(&conn, note_id).unwrap().len(), 2);

    // ... until an explicit prune, which also drops its edge.
    let pruned = whiteboard::prune(&conn, note_id).unwrap();
    assert_eq!(pruned, vec![uids[1].clone()]);
    let layout = whiteboard::load_layout(&conn, note_id).unwrap();
    assert_eq!(layout.cards.len(), 1);
    assert!(layout.orphans.is_empty());
    assert!(whiteboard::list_edges(&conn, note_id).unwrap().is_empty());
}

#[test]
fn replacing_cards_prunes_dangling_edges() {
    let (_dir, conn) = temp_db();
    let (note_id, uids) = note_with_blocks(&conn, "重排", 3);
    whiteboard::add_edge(&conn, note_id, &WhiteboardEdge::new(&uids[0], &uids[1])).unwrap();
    whiteboard::add_edge(&conn, note_id, &WhiteboardEdge::new(&uids[1], &uids[2])).unwrap();

    whiteboard::replace_cards(
        &conn,
        note_id,
        &[
            WhiteboardCard::new(&uids[0], 0.0, 0.0),
            WhiteboardCard::new(&uids[1], 10.0, 10.0),
        ],
    )
    .unwrap();

    let cards = whiteboard::list_cards(&conn, note_id).unwrap();
    assert_eq!(cards.len(), 2);
    let edges = whiteboard::list_edges(&conn, note_id).unwrap();
    assert_eq!(edges.len(), 1, "the edge to the removed card is gone");
    assert_eq!(edges[0].from_uid, uids[0]);
}

#[test]
fn unknown_note_is_not_found_and_reset_clears_state() {
    let (_dir, conn) = temp_db();
    let (note_id, uids) = note_with_blocks(&conn, "重置", 1);
    whiteboard::upsert_card(&conn, note_id, &WhiteboardCard::new(&uids[0], 0.0, 0.0)).unwrap();
    whiteboard::save_viewport(&conn, note_id, WhiteboardViewport::default()).unwrap();

    let error = whiteboard::upsert_card(&conn, 9999, &WhiteboardCard::new(&uids[0], 0.0, 0.0))
        .unwrap_err();
    assert!(matches!(error, WhiteboardError::NotFound(_)), "got {error:?}");
    assert!(matches!(
        whiteboard::load_layout(&conn, 9999).unwrap_err(),
        WhiteboardError::NotFound(_)
    ));

    whiteboard::clear_layout(&conn, note_id).unwrap();
    let layout = whiteboard::load_layout(&conn, note_id).unwrap();
    assert!(layout.cards.is_empty());
    assert!(layout.edges.is_empty());
    assert_eq!(layout.viewport, WhiteboardViewport::default());
    // The note itself is untouched.
    assert!(znotes_core::note::get_note(&conn, note_id).is_ok());
}

#[test]
fn a_note_without_state_loads_an_empty_layout() {
    let (_dir, conn) = temp_db();
    let (note_id, _uids) = note_with_blocks(&conn, "空白白板", 1);

    let layout = whiteboard::load_layout(&conn, note_id).unwrap();
    assert_eq!(layout.viewport, WhiteboardViewport::default());
    assert!(layout.cards.is_empty());
    assert!(layout.edges.is_empty());
    assert!(layout.orphans.is_empty());
}
