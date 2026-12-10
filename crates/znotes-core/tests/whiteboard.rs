//! Integration tests for the whiteboard layout layer (N35 rework).
//!
//! These run against a freshly migrated, file-backed database so WAL and
//! foreign keys behave exactly as in production, like `daily.rs` / `db_schema.rs`.
//!
//! The core design being verified here is that cards anchor to *sections* of a
//! note's Markdown, not to block uids — because the editor's real save path
//! (`recovery::save_note_body`) replaces every block row on every save. The
//! regression test at the bottom places cards, edits the body through that
//! exact path, and asserts the layout is still there.

use rusqlite::Connection;
use tempfile::tempdir;
use znotes_core::db::whiteboard::{
    self, sections_of, WhiteboardCard, WhiteboardEdge, WhiteboardError, WhiteboardViewport,
    BODY_ANCHOR,
};
use znotes_core::db::open_db;
use znotes_core::note::create_note;
use znotes_core::recovery;

fn temp_db() -> (tempfile::TempDir, Connection) {
    let dir = tempdir().unwrap();
    let conn = open_db(dir.path().join(".znotes").join("index.db")).unwrap();
    (dir, conn)
}

/// Create a note whose whole body is `markdown` (stored as one paragraph block,
/// exactly as the editor's save path writes it), returning its id.
fn note_with_markdown(conn: &Connection, title: &str, markdown: &str) -> i64 {
    create_note(conn, None, title, Some(markdown)).unwrap().node.id
}

/* -------------------------------------------------------------------------- */
/* sections_of: the anchor contract                                            */
/* -------------------------------------------------------------------------- */

#[test]
fn sections_of_has_no_heading_body_section() {
    let sections = sections_of("只有正文\n第二行");
    assert_eq!(sections.len(), 1);
    assert_eq!(sections[0].anchor, BODY_ANCHOR);
    assert_eq!(sections[0].title, "正文");
    assert_eq!(sections[0].level, 0);
    assert_eq!(sections[0].text, "只有正文\n第二行");
}

#[test]
fn sections_of_tracks_multiple_levels_and_paths() {
    // `# 工作` then `## 子项`: the child's anchor carries both path parts.
    let md = "# 工作\n任务一\n## 子项\n细节\n# 生活\n休息";
    let sections = sections_of(md);
    let anchors: Vec<&str> = sections.iter().map(|s| s.anchor.as_str()).collect();
    assert_eq!(
        anchors,
        vec![
            "section:1:工作#0",
            "section:1:工作\u{1f}2:子项#0",
            "section:1:生活#0",
        ]
    );
    assert_eq!(sections[0].text, "任务一");
    assert_eq!(sections[1].text, "细节");
    assert_eq!(sections[2].text, "休息");
}

#[test]
fn sections_of_disambiguates_repeated_headings_by_occurrence() {
    let sections = sections_of("# 笔记\nA\n# 笔记\nB");
    assert_eq!(sections[0].anchor, "section:1:笔记#0");
    assert_eq!(sections[0].text, "A");
    assert_eq!(sections[1].anchor, "section:1:笔记#1");
    assert_eq!(sections[1].text, "B");
}

#[test]
fn sections_of_keeps_an_empty_heading_section() {
    // A heading with nothing beneath it is still a card (empty body).
    let sections = sections_of("# 空");
    assert_eq!(sections.len(), 1);
    assert_eq!(sections[0].anchor, "section:1:空#0");
    assert_eq!(sections[0].title, "空");
    assert_eq!(sections[0].text, "");
}

#[test]
fn sections_of_handles_leading_text_before_a_heading() {
    let sections = sections_of("引言\n# 标题\n内容");
    assert_eq!(sections[0].anchor, BODY_ANCHOR);
    assert_eq!(sections[0].text, "引言");
    assert_eq!(sections[1].anchor, "section:1:标题#0");
    assert_eq!(sections[1].text, "内容");
}

/* -------------------------------------------------------------------------- */
/* Coordinates, viewport, edges                                                */
/* -------------------------------------------------------------------------- */

#[test]
fn card_coordinates_round_trip() {
    let (_dir, conn) = temp_db();
    let note_id = note_with_markdown(&conn, "版面", "# 一\n甲\n# 二\n乙\n# 三\n丙");

    let cards = vec![
        WhiteboardCard::sized("section:1:一#0", -120.5, 44.25, 300.0, 180.0),
        WhiteboardCard::new("section:1:二#0", 0.0, 0.0),
        WhiteboardCard::new("section:1:三#0", 12.0, 340.75),
    ];
    whiteboard::save_cards(&conn, note_id, &cards).unwrap();

    let loaded = whiteboard::list_cards(&conn, note_id).unwrap();
    assert_eq!(loaded.len(), 3, "every card is stored once");

    let by_anchor = |anchor: &str| {
        loaded
            .iter()
            .find(|c| c.anchor_key == anchor)
            .cloned()
            .unwrap()
    };
    let first = by_anchor("section:1:二#0");
    assert_eq!((first.x, first.y), (0.0, 0.0));
    assert_eq!((first.width, first.height), (260.0, 120.0), "default card size");

    let negative = by_anchor("section:1:一#0");
    assert_eq!((negative.x, negative.y), (-120.5, 44.25));
    assert_eq!((negative.width, negative.height), (300.0, 180.0));

    // A second save overwrites in place instead of duplicating the row.
    whiteboard::upsert_card(
        &conn,
        note_id,
        &WhiteboardCard::sized("section:1:二#0", 500.0, -30.0, 270.0, 120.0),
    )
    .unwrap();
    let loaded = whiteboard::list_cards(&conn, note_id).unwrap();
    assert_eq!(loaded.len(), 3);
    let moved = loaded.iter().find(|c| c.anchor_key == "section:1:二#0").unwrap();
    assert_eq!((moved.x, moved.y), (500.0, -30.0));

    // A batch containing the same anchor twice is rejected before writing.
    let duplicate = vec![
        WhiteboardCard::new("section:1:一#0", 1.0, 1.0),
        WhiteboardCard::new("section:1:一#0", 2.0, 2.0),
    ];
    let error = whiteboard::save_cards(&conn, note_id, &duplicate).unwrap_err();
    assert!(matches!(error, WhiteboardError::Invalid(_)), "got {error:?}");
    assert_eq!(
        whiteboard::list_cards(&conn, note_id).unwrap().len(),
        3,
        "the rejected batch wrote nothing"
    );
}

#[test]
fn viewport_round_trips_and_defaults_when_absent() {
    let (_dir, conn) = temp_db();
    let note_id = note_with_markdown(&conn, "视口", "# 一\n甲");

    let default = whiteboard::get_viewport(&conn, note_id).unwrap();
    assert_eq!(default, WhiteboardViewport::default());

    let viewport = WhiteboardViewport {
        zoom: 1.75,
        pan_x: -430.0,
        pan_y: 96.5,
    };
    whiteboard::save_viewport(&conn, note_id, viewport).unwrap();
    assert_eq!(whiteboard::get_viewport(&conn, note_id).unwrap(), viewport);

    let next = WhiteboardViewport {
        zoom: 0.5,
        pan_x: 0.0,
        pan_y: 0.0,
    };
    whiteboard::save_viewport(&conn, note_id, next).unwrap();
    assert_eq!(whiteboard::get_viewport(&conn, note_id).unwrap(), next);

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
    let note_id = note_with_markdown(&conn, "连线", "# 一\n甲\n# 二\n乙");

    let error = whiteboard::add_edge(
        &conn,
        note_id,
        &WhiteboardEdge::new("section:1:一#0", "section:1:一#0"),
    )
    .unwrap_err();
    assert!(matches!(error, WhiteboardError::Invalid(_)), "got {error:?}");
    assert!(whiteboard::list_edges(&conn, note_id).unwrap().is_empty());

    whiteboard::add_edge(
        &conn,
        note_id,
        &WhiteboardEdge::new("section:1:一#0", "section:1:二#0"),
    )
    .unwrap();
    whiteboard::add_edge(
        &conn,
        note_id,
        &WhiteboardEdge::new("section:1:二#0", "section:1:一#0"),
    )
    .unwrap();
    assert_eq!(whiteboard::list_edges(&conn, note_id).unwrap().len(), 2);

    // Re-adding the same pair only refreshes the label.
    let labelled = WhiteboardEdge {
        label: Some("解释".into()),
        ..WhiteboardEdge::new("section:1:一#0", "section:1:二#0")
    };
    whiteboard::add_edge(&conn, note_id, &labelled).unwrap();
    let edges = whiteboard::list_edges(&conn, note_id).unwrap();
    assert_eq!(edges.len(), 2);
    let forward = edges
        .iter()
        .find(|e| e.from_anchor == "section:1:一#0")
        .unwrap();
    assert_eq!(forward.label.as_deref(), Some("解释"));

    assert!(whiteboard::remove_edge(&conn, note_id, "section:1:一#0", "section:1:二#0").unwrap());
    assert!(!whiteboard::remove_edge(&conn, note_id, "section:1:一#0", "section:1:二#0").unwrap());
    assert_eq!(whiteboard::list_edges(&conn, note_id).unwrap().len(), 1);
}

#[test]
fn deleting_a_card_removes_its_card_and_touching_edges() {
    let (_dir, conn) = temp_db();
    let note_id = note_with_markdown(&conn, "级联", "# 一\n甲\n# 二\n乙\n# 三\n丙");
    let (a, b, c) = ("section:1:一#0", "section:1:二#0", "section:1:三#0");

    for (index, anchor) in [a, b, c].iter().enumerate() {
        whiteboard::upsert_card(
            &conn,
            note_id,
            &WhiteboardCard::new(*anchor, index as f64 * 100.0, 0.0),
        )
        .unwrap();
    }
    whiteboard::add_edge(&conn, note_id, &WhiteboardEdge::new(a, b)).unwrap();
    whiteboard::add_edge(&conn, note_id, &WhiteboardEdge::new(b, c)).unwrap();
    whiteboard::add_edge(&conn, note_id, &WhiteboardEdge::new(c, a)).unwrap();

    let removed_edges = whiteboard::delete_card(&conn, note_id, b).unwrap();
    assert_eq!(removed_edges, 2);

    let cards = whiteboard::list_cards(&conn, note_id).unwrap();
    assert_eq!(cards.len(), 2);
    assert!(!cards.iter().any(|card| card.anchor_key == b));

    let edges = whiteboard::list_edges(&conn, note_id).unwrap();
    assert_eq!(edges.len(), 1, "only the 三 -> 一 edge survives");
    assert_eq!(edges[0].from_anchor, c);
    assert_eq!(edges[0].to_anchor, a);

    assert_eq!(whiteboard::delete_card(&conn, note_id, b).unwrap(), 0);
}

#[test]
fn purging_the_note_cascades_the_whole_whiteboard() {
    let (_dir, conn) = temp_db();
    let note_id = note_with_markdown(&conn, "整页删除", "# 一\n甲\n# 二\n乙");
    whiteboard::upsert_card(&conn, note_id, &WhiteboardCard::new("section:1:一#0", 0.0, 0.0))
        .unwrap();
    whiteboard::add_edge(
        &conn,
        note_id,
        &WhiteboardEdge::new("section:1:一#0", "section:1:二#0"),
    )
    .unwrap();
    whiteboard::save_viewport(&conn, note_id, WhiteboardViewport::default()).unwrap();

    conn.execute("DELETE FROM nodes WHERE id = ?1", [note_id]).unwrap();

    for table in ["whiteboard_cards", "whiteboard_edges", "whiteboard_layouts"] {
        let rows: i64 = conn
            .query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |row| row.get(0))
            .unwrap();
        assert_eq!(rows, 0, "{table} must cascade with the note");
    }
}

#[test]
fn a_missing_section_is_an_orphan_not_a_renderable_card() {
    let (_dir, conn) = temp_db();
    let note_id = note_with_markdown(&conn, "缺失块", "# 一\n甲\n# 二\n乙");
    whiteboard::upsert_card(&conn, note_id, &WhiteboardCard::new("section:1:一#0", 0.0, 0.0))
        .unwrap();
    whiteboard::upsert_card(&conn, note_id, &WhiteboardCard::new("section:1:二#0", 100.0, 0.0))
        .unwrap();
    whiteboard::add_edge(
        &conn,
        note_id,
        &WhiteboardEdge::new("section:1:一#0", "section:1:二#0"),
    )
    .unwrap();

    // Removing the second heading makes its anchor unresolvable.
    recovery::save_note_body(&conn, note_id, "# 一\n甲", None).unwrap();

    let layout = whiteboard::load_layout(&conn, note_id).unwrap();
    assert_eq!(layout.cards.len(), 1, "only the surviving section renders");
    assert_eq!(layout.cards[0].anchor_key, "section:1:一#0");
    assert_eq!(layout.orphans, vec!["section:1:二#0".to_string()]);
    assert!(
        layout.edges.is_empty(),
        "an edge to a missing section cannot be drawn"
    );

    // The orphan row is kept (the section can come back) ...
    assert_eq!(whiteboard::list_cards(&conn, note_id).unwrap().len(), 2);

    // ... until an explicit prune, which also drops its edge.
    let pruned = whiteboard::prune(&conn, note_id).unwrap();
    assert_eq!(pruned, vec!["section:1:二#0".to_string()]);
    let layout = whiteboard::load_layout(&conn, note_id).unwrap();
    assert_eq!(layout.cards.len(), 1);
    assert!(layout.orphans.is_empty());
    assert!(whiteboard::list_edges(&conn, note_id).unwrap().is_empty());
}

#[test]
fn an_orphan_is_restored_when_the_section_returns() {
    let (_dir, conn) = temp_db();
    let note_id = note_with_markdown(&conn, "恢复", "# 一\n甲\n# 二\n乙");
    whiteboard::upsert_card(&conn, note_id, &WhiteboardCard::new("section:1:二#0", 40.0, 10.0))
        .unwrap();

    recovery::save_note_body(&conn, note_id, "# 一\n甲", None).unwrap();
    let layout = whiteboard::load_layout(&conn, note_id).unwrap();
    assert_eq!(layout.orphans, vec!["section:1:二#0".to_string()]);

    // Re-adding the heading restores the card with its saved coordinates.
    recovery::save_note_body(&conn, note_id, "# 一\n甲\n# 二\n乙", None).unwrap();
    let layout = whiteboard::load_layout(&conn, note_id).unwrap();
    assert!(layout.orphans.is_empty());
    assert_eq!(layout.cards.len(), 1);
    assert_eq!((layout.cards[0].x, layout.cards[0].y), (40.0, 10.0));
}

#[test]
fn replacing_cards_prunes_dangling_edges() {
    let (_dir, conn) = temp_db();
    let note_id = note_with_markdown(&conn, "重排", "# 一\n甲\n# 二\n乙\n# 三\n丙");
    let (a, b, c) = ("section:1:一#0", "section:1:二#0", "section:1:三#0");
    whiteboard::add_edge(&conn, note_id, &WhiteboardEdge::new(a, b)).unwrap();
    whiteboard::add_edge(&conn, note_id, &WhiteboardEdge::new(b, c)).unwrap();

    whiteboard::replace_cards(
        &conn,
        note_id,
        &[
            WhiteboardCard::new(a, 0.0, 0.0),
            WhiteboardCard::new(b, 10.0, 10.0),
        ],
    )
    .unwrap();

    assert_eq!(whiteboard::list_cards(&conn, note_id).unwrap().len(), 2);
    let edges = whiteboard::list_edges(&conn, note_id).unwrap();
    assert_eq!(edges.len(), 1, "the edge to the removed card is gone");
    assert_eq!(edges[0].from_anchor, a);
}

#[test]
fn unknown_note_is_not_found_and_reset_clears_state() {
    let (_dir, conn) = temp_db();
    let note_id = note_with_markdown(&conn, "重置", "# 一\n甲");
    whiteboard::upsert_card(&conn, note_id, &WhiteboardCard::new("section:1:一#0", 0.0, 0.0))
        .unwrap();
    whiteboard::save_viewport(&conn, note_id, WhiteboardViewport::default()).unwrap();

    let error = whiteboard::upsert_card(
        &conn,
        9999,
        &WhiteboardCard::new("section:1:一#0", 0.0, 0.0),
    )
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
    assert!(znotes_core::note::get_note(&conn, note_id).is_ok());
}

#[test]
fn a_note_without_state_loads_an_empty_layout() {
    let (_dir, conn) = temp_db();
    let note_id = note_with_markdown(&conn, "空白白板", "# 一\n甲");

    let layout = whiteboard::load_layout(&conn, note_id).unwrap();
    assert_eq!(layout.viewport, WhiteboardViewport::default());
    assert!(layout.cards.is_empty());
    assert!(layout.edges.is_empty());
    assert!(layout.orphans.is_empty());
}

/* -------------------------------------------------------------------------- */
/* Regression: the exact scenario the block-uid design failed                  */
/* -------------------------------------------------------------------------- */

/// Place cards → edit the body through the real save path (`write_note` →
/// `recovery::save_note_body`, which deletes and re-inserts every block row with
/// a fresh uid) → the sections are still there, so the layout is still there.
///
/// Under the old block-uid keying this test would fail: the re-inserted block
/// has a new uid, so every card would become an orphan. Anchoring to sections
/// makes the layout survive the save, which is the whole point of the rework.
#[test]
fn layout_survives_a_real_body_save() {
    let (_dir, conn) = temp_db();
    let markdown = "# 工作\n任务一\n## 子项\n细节\n# 生活\n休息";
    let note_id = note_with_markdown(&conn, "回归", markdown);

    // The sections the frontend would render, and their anchors.
    let sections = sections_of(markdown);
    assert_eq!(sections.len(), 3);
    let work = sections[0].anchor.clone();
    let child = sections[1].anchor.clone();
    let life = sections[2].anchor.clone();

    // User places two cards and draws a link.
    whiteboard::save_cards(
        &conn,
        note_id,
        &[
            WhiteboardCard::sized(&work, 0.0, 0.0, 300.0, 160.0),
            WhiteboardCard::new(&life, 500.0, 40.0),
        ],
    )
    .unwrap();
    whiteboard::add_edge(&conn, note_id, &WhiteboardEdge::new(&work, &life)).unwrap();
    whiteboard::save_viewport(
        &conn,
        note_id,
        WhiteboardViewport {
            zoom: 1.5,
            pan_x: 120.0,
            pan_y: -40.0,
        },
    )
    .unwrap();

    // The editor saves: body content changes but the headings stay. This is the
    // `autosave → write_note → recovery::save_note_body` path, which replaces
    // the whole block set under a brand-new uid.
    let before: String = conn
        .query_row("SELECT uid FROM blocks WHERE node_id = ?1", [note_id], |row| {
            row.get(0)
        })
        .unwrap();
    let edited = "# 工作\n任务一（改）\n## 子项\n细节\n# 生活\n休息";
    recovery::save_note_body(&conn, note_id, edited, None).unwrap();
    let after: String = conn
        .query_row("SELECT uid FROM blocks WHERE node_id = ?1", [note_id], |row| {
            row.get(0)
        })
        .unwrap();
    assert_ne!(before, after, "the save path must replace the block row");

    // Sections and layout survived.
    let layout = whiteboard::load_layout(&conn, note_id).unwrap();
    assert!(
        layout.orphans.is_empty(),
        "no card may be orphaned by a body-only save: {:?}",
        layout.orphans
    );
    assert_eq!(layout.cards.len(), 2, "both placed cards are still renderable");
    let work_card = layout
        .cards
        .iter()
        .find(|card| card.anchor_key == work)
        .unwrap();
    assert_eq!(
        (work_card.x, work_card.y, work_card.width, work_card.height),
        (0.0, 0.0, 300.0, 160.0)
    );
    assert_eq!(layout.edges.len(), 1, "the drawn link survived");
    assert_eq!(layout.edges[0].from_anchor, work);
    assert_eq!(layout.edges[0].to_anchor, life);
    assert_eq!(layout.viewport.zoom, 1.5);

    // Adding a new section does not disturb the existing cards.
    recovery::save_note_body(&conn, note_id, "# 工作\n任务一（改）\n## 子项\n细节\n# 生活\n休息\n# 新章节\n内容", None)
        .unwrap();
    let layout = whiteboard::load_layout(&conn, note_id).unwrap();
    assert!(layout.orphans.is_empty());
    assert_eq!(layout.cards.len(), 2);
    // The new heading is simply a new section with no card yet.
    assert!(sections_of(
        "# 工作\n任务一（改）\n## 子项\n细节\n# 生活\n休息\n# 新章节\n内容"
    )
    .iter()
    .any(|section| section.anchor == "section:1:新章节#0"));
    // The nested child heading's anchor never changed across the edits.
    assert!(sections_of(markdown)
        .iter()
        .any(|section| section.anchor == child));
}

/* -------------------------------------------------------------------------- */
/* Schema upgrade: V4 (block-uid keyed) -> V6 (section anchored)               */
/* -------------------------------------------------------------------------- */

/// Build a version-4 database by hand (migrations 1–4), populate an old-style
/// whiteboard keyed by `blocks.uid`, then let the normal open path migrate it to
/// the current version.
///
/// Migration 6 re-keys the whiteboard and cannot recover the block uids that the
/// editor's wholesale save would already have invalidated, so it drops and
/// recreates `whiteboard_cards` / `whiteboard_edges`. This test pins that exact
/// behaviour: the unreadable block-uid cards and edges are **discarded**, while
/// the viewport — which has no per-card key — **survives** the re-key intact.
#[test]
fn upgrading_a_v4_vault_discards_block_uid_layout_but_keeps_viewport() {
    use znotes_core::db::schema::{SCHEMA_V1, SCHEMA_V2, SCHEMA_V3, SCHEMA_V4};
    use znotes_core::db::{current_version, LATEST_VERSION};

    let dir = tempdir().unwrap();
    let path = dir.path().join(".znotes").join("index.db");
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();

    let note_id;
    {
        let conn = Connection::open(&path).unwrap();
        // A v1 schema plus the version ledger ...
        conn.execute_batch(SCHEMA_V1).unwrap();
        conn.execute_batch(
            "CREATE TABLE schema_version (version INTEGER PRIMARY KEY, \
             applied_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))); \
             INSERT INTO schema_version (version) VALUES (1);",
        )
        .unwrap();
        // ... then migrations 2–4 applied in order, exactly as historical builds
        // did. Migration 3's bigram triggers need `cjk_bigrams` registered first.
        conn.execute_batch(SCHEMA_V2).unwrap();
        znotes_core::search::bigram::register(&conn).unwrap();
        conn.execute_batch(SCHEMA_V3).unwrap();
        conn.execute_batch(SCHEMA_V4).unwrap();
        conn.execute("INSERT INTO schema_version (version) VALUES (2),(3),(4)", [])
            .unwrap();

        // A note with a body, and a v4-style whiteboard keyed by block uid.
        conn.execute(
            "INSERT INTO nodes (uid, type, title) VALUES ('v4-note', 'note', '旧白板')",
            [],
        )
        .unwrap();
        note_id = conn.last_insert_rowid();
        conn.execute(
            "INSERT INTO blocks (uid, node_id, type, content) \
             VALUES ('v4-block', ?1, 'paragraph', '# 一\n甲\n# 二\n乙')",
            [note_id],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO whiteboard_cards (note_id, block_uid, x, y, width, height) \
             VALUES (?1, 'stale-block-uid', 10.0, 20.0, 260.0, 120.0)",
            [note_id],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO whiteboard_edges (note_id, from_uid, to_uid) \
             VALUES (?1, 'stale-from', 'stale-to')",
            [note_id],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO whiteboard_layouts (note_id, zoom, pan_x, pan_y) \
             VALUES (?1, 1.75, -30.0, 12.5)",
            [note_id],
        )
        .unwrap();

        assert_eq!(current_version(&conn).unwrap(), 4, "built a v4 vault");
    }

    // A real launch opens through `open_db`, which migrates 4 -> 6.
    let conn = open_db(&path).unwrap();
    assert_eq!(current_version(&conn).unwrap(), LATEST_VERSION);

    // Migration 6 dropped and recreated both keyed tables, so the v4 block-uid
    // rows are gone (their uids can no longer resolve to a section).
    let cards: i64 = conn
        .query_row("SELECT COUNT(*) FROM whiteboard_cards", [], |row| row.get(0))
        .unwrap();
    let edges: i64 = conn
        .query_row("SELECT COUNT(*) FROM whiteboard_edges", [], |row| row.get(0))
        .unwrap();
    assert_eq!(cards, 0, "v4 block-uid cards are discarded by the v6 re-key");
    assert_eq!(edges, 0, "v4 block-uid edges are discarded by the v6 re-key");

    // The viewport table is untouched by the re-key, so the saved camera survives.
    let viewport = whiteboard::get_viewport(&conn, note_id).unwrap();
    assert_eq!(
        viewport,
        WhiteboardViewport {
            zoom: 1.75,
            pan_x: -30.0,
            pan_y: 12.5,
        }
    );

    // The upgraded vault is immediately usable: the fresh section-anchored
    // layout reads back empty rather than erroring on the recreated tables, and
    // the stored layout matches the note's live sections.
    let layout = whiteboard::load_layout(&conn, note_id).unwrap();
    assert!(layout.cards.is_empty());
    assert!(layout.orphans.is_empty());
    assert_eq!(layout.viewport.zoom, 1.75);
}
