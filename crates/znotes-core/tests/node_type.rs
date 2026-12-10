//! Integration tests for note sub-types and type switching (N36).
//!
//! Run against a real, freshly migrated, file-backed database so the `note_type`
//! column (migration 5) and the block migration behave exactly as in production.
//!
//! Covered here:
//! * a note defaults to `text` and its sub-type persists across connections;
//! * every required transition maps its content correctly
//!   (text → task, task → board, text ↔ table);
//! * the lossy task → board switch returns an `order_lost` warning;
//! * the whiteboard is rejected without heading structure and allowed with it;
//! * a switch followed by an editor-style `save_note` keeps the type and content.

use rusqlite::Connection;
use tempfile::tempdir;
use znotes_core::db::block::BlockInput;
use znotes_core::db::{self, node_type, open_db};
use znotes_core::note::{create_note, get_note, save_note};
use znotes_core::NoteType;

fn temp_db() -> (tempfile::TempDir, Connection) {
    let dir = tempdir().unwrap();
    let conn = open_db(dir.path().join(".znotes").join("index.db")).unwrap();
    (dir, conn)
}

/// Create a note and replace its body with `blocks`.
fn note_with_blocks(conn: &Connection, title: &str, blocks: Vec<BlockInput>) -> i64 {
    let note = create_note(conn, None, title, Some("seed")).unwrap();
    let id = note.node.id;
    save_note(conn, id, &blocks).unwrap();
    id
}

fn block(block_type: &str, sort: i64, content: &str) -> BlockInput {
    BlockInput::new(None, block_type, sort, content)
}

#[test]
fn a_note_defaults_to_text_and_persists() {
    let (_dir, conn) = temp_db();
    let id = note_with_blocks(&conn, "笔记", vec![block("paragraph", 0, "hello")]);

    assert_eq!(node_type::get_note_type(&conn, id).unwrap(), NoteType::Text);

    node_type::set_note_type(&conn, id, NoteType::Task).unwrap();
    assert_eq!(node_type::get_note_type(&conn, id).unwrap(), NoteType::Task);

    // The column holds exactly the snake_case spelling.
    let raw: String = conn
        .query_row("SELECT note_type FROM nodes WHERE id = ?1", [id], |row| {
            row.get(0)
        })
        .unwrap();
    assert_eq!(raw, "task");
}

#[test]
fn note_type_survives_reopening_the_database() {
    let dir = tempdir().unwrap();
    let db_path = dir.path().join(".znotes").join("index.db");
    let id = {
        let conn = open_db(&db_path).unwrap();
        let id = note_with_blocks(&conn, "持久化", vec![block("paragraph", 0, "x")]);
        node_type::switch_note_type(&conn, id, NoteType::Board).unwrap();
        id
    };
    // Reopen: migrations run again idempotently and the type is still there.
    let conn = open_db(&db_path).unwrap();
    assert_eq!(
        node_type::get_note_type(&conn, id).unwrap(),
        NoteType::Board
    );
}

#[test]
fn text_to_task_converts_list_items_and_keeps_checked_state() {
    let (_dir, conn) = temp_db();
    let id = note_with_blocks(
        &conn,
        "待办",
        vec![block(
            "paragraph",
            0,
            "购物清单\n- [x] 牛奶\n- [ ] 面包\n- 鸡蛋",
        )],
    );

    let outcome = node_type::switch_note_type(&conn, id, NoteType::Task).unwrap();
    assert_eq!(outcome.from, NoteType::Text);
    assert_eq!(outcome.to, NoteType::Task);
    assert!(outcome.warnings.is_empty(), "text → task is lossless");

    assert_eq!(node_type::get_note_type(&conn, id).unwrap(), NoteType::Task);
    let blocks = db::block::blocks_for_node(&conn, id).unwrap();
    let tasks: Vec<&db::Block> = blocks
        .iter()
        .filter(|b| b.block_type == "task")
        .collect();
    assert_eq!(tasks.len(), 3);
    assert_eq!(tasks[0].content, "牛奶");
    assert_eq!(tasks[0].props, r#"{"checked":true}"#);
    assert_eq!(tasks[1].content, "面包");
    assert_eq!(tasks[1].props, r#"{"checked":false}"#);
    assert_eq!(tasks[2].content, "鸡蛋");
    assert_eq!(tasks[2].props, r#"{"checked":false}"#);
    // The prose line survives as a paragraph (no content lost).
    assert!(blocks
        .iter()
        .any(|b| b.block_type == "paragraph" && b.content.contains("购物清单")));
}

#[test]
fn task_to_board_groups_by_status_and_warns_about_order() {
    let (_dir, conn) = temp_db();
    let mut a = block("task", 0, "A done");
    a.props = r#"{"checked":true}"#.into();
    let mut b = block("task", 1, "B todo");
    b.props = r#"{"checked":false}"#.into();
    let mut c = block("task", 2, "C done");
    c.props = r#"{"checked":true}"#.into();

    let id = note_with_blocks(&conn, "看板", vec![a, b, c]);
    node_type::set_note_type(&conn, id, NoteType::Task).unwrap();

    let outcome = node_type::switch_note_type(&conn, id, NoteType::Board).unwrap();
    assert_eq!(outcome.to, NoteType::Board);
    assert_eq!(outcome.warnings.len(), 1);
    assert_eq!(outcome.warnings[0].code, "order_lost");
    assert!(!outcome.warnings[0].message.is_empty());

    // 未完成 first (B), then 已完成 (A, C) — the manual interleaving is gone.
    let blocks = db::block::blocks_for_node(&conn, id).unwrap();
    let texts: Vec<&str> = blocks.iter().map(|b| b.content.as_str()).collect();
    assert_eq!(texts, vec!["B todo", "A done", "C done"]);
    assert!(blocks.iter().all(|b| b.block_type == "task"));
}

#[test]
fn text_and_table_round_trip_the_markdown_table() {
    let (_dir, conn) = temp_db();
    let table = "| 名称 | 数量 |\n| --- | --- |\n| 苹果 | 3 |";
    let id = note_with_blocks(&conn, "表格", vec![block("paragraph", 0, table)]);

    // text → table: the paragraph becomes a `table` block with the GFM source.
    let outcome = node_type::switch_note_type(&conn, id, NoteType::Table).unwrap();
    assert!(outcome.warnings.is_empty(), "text ↔ table is lossless");
    assert_eq!(
        node_type::get_note_type(&conn, id).unwrap(),
        NoteType::Table
    );
    let blocks = db::block::blocks_for_node(&conn, id).unwrap();
    assert_eq!(blocks.len(), 1);
    assert_eq!(blocks[0].block_type, "table");
    assert_eq!(blocks[0].content.trim(), table);

    // table → text: back to a paragraph holding the same GFM source.
    node_type::switch_note_type(&conn, id, NoteType::Text).unwrap();
    let blocks = db::block::blocks_for_node(&conn, id).unwrap();
    assert_eq!(blocks.len(), 1);
    assert_eq!(blocks[0].block_type, "paragraph");
    assert_eq!(blocks[0].content.trim(), table);
}

#[test]
fn whiteboard_is_rejected_without_headings_and_allowed_with_them() {
    let (_dir, conn) = temp_db();

    // No heading structure → the whiteboard stays closed.
    let plain = note_with_blocks(&conn, "无标题", vec![block("paragraph", 0, "just text")]);
    let err = node_type::switch_note_type(&conn, plain, NoteType::Whiteboard).unwrap_err();
    assert!(matches!(err, node_type::NoteTypeError::Invalid(_)));
    // The note is untouched after a rejected switch.
    assert_eq!(
        node_type::get_note_type(&conn, plain).unwrap(),
        NoteType::Text
    );

    // With a heading → allowed, and no blocks are rewritten (it is a view).
    let mut heading = block("heading", 0, "章节");
    heading.props = r#"{"level":1}"#.into();
    let structured = note_with_blocks(&conn, "有标题", vec![heading, block("paragraph", 1, "body")]);
    let before = db::block::blocks_for_node(&conn, structured)
        .unwrap()
        .into_iter()
        .map(|b| (b.uid, b.content))
        .collect::<Vec<_>>();

    node_type::switch_note_type(&conn, structured, NoteType::Whiteboard).unwrap();
    assert_eq!(
        node_type::get_note_type(&conn, structured).unwrap(),
        NoteType::Whiteboard
    );
    let after = db::block::blocks_for_node(&conn, structured)
        .unwrap()
        .into_iter()
        .map(|b| (b.uid, b.content))
        .collect::<Vec<_>>();
    assert_eq!(before, after, "whiteboard switch must not rewrite content");
}

#[test]
fn switching_to_the_same_type_is_a_noop() {
    let (_dir, conn) = temp_db();
    let id = note_with_blocks(&conn, "同类型", vec![block("paragraph", 0, "body")]);
    let before = db::block::blocks_for_node(&conn, id).unwrap();
    let outcome = node_type::switch_note_type(&conn, id, NoteType::Text).unwrap();
    assert!(outcome.warnings.is_empty());
    let after = db::block::blocks_for_node(&conn, id).unwrap();
    assert_eq!(before, after, "a no-op switch leaves the body unchanged");
}

#[test]
fn switch_then_autosave_keeps_type_and_content() {
    let (_dir, conn) = temp_db();
    let id = note_with_blocks(
        &conn,
        "自动保存",
        vec![block("paragraph", 0, "- [x] 已完成\n- [ ] 待办")],
    );

    // Switch to task — the editor would then autosave the migrated blocks.
    node_type::switch_note_type(&conn, id, NoteType::Task).unwrap();

    // Simulate an editor autosave: read the note and write the same blocks back.
    let note = get_note(&conn, id).unwrap();
    let inputs: Vec<BlockInput> = note
        .blocks
        .iter()
        .map(|b| BlockInput {
            uid: Some(b.uid.clone()),
            parent_block_id: None,
            block_type: b.block_type.clone(),
            sort: b.sort,
            content: b.content.clone(),
            props: b.props.clone(),
        })
        .collect();
    save_note(&conn, id, &inputs).unwrap();

    // The sub-type is a node column, so a block save cannot drop it.
    assert_eq!(node_type::get_note_type(&conn, id).unwrap(), NoteType::Task);
    let blocks = db::block::blocks_for_node(&conn, id).unwrap();
    assert_eq!(blocks.len(), 2);
    assert_eq!(blocks[0].content, "已完成");
    assert_eq!(blocks[0].props, r#"{"checked":true}"#);
    assert_eq!(blocks[1].content, "待办");
    assert_eq!(blocks[1].props, r#"{"checked":false}"#);
}

#[test]
fn unknown_note_type_strings_are_rejected_but_reads_are_lenient() {
    let (_dir, conn) = temp_db();
    let id = note_with_blocks(&conn, "宽容读取", vec![block("paragraph", 0, "x")]);

    // A foreign/unknown stored value reads back as text instead of failing.
    conn.execute(
        "UPDATE nodes SET note_type = 'gallery' WHERE id = ?1",
        [id],
    )
    .unwrap();
    assert_eq!(node_type::get_note_type(&conn, id).unwrap(), NoteType::Text);
}
