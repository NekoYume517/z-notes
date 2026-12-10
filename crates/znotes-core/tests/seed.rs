//! Integration tests for first-run vault seeding (N78).
//!
//! [`znotes_core::seed::seed_if_empty`] is the only writer here; the desktop
//! `open_vault` command calls it right after the migrations run. The tests pin
//! the contract:
//!
//! * an empty vault gets exactly the welcome and tutorial notes, welcome first
//!   in both the tree (`sort`) and the default list (`updated_at`);
//! * a vault that already holds a node (live or soft-deleted) is left untouched;
//! * repeated calls never duplicate the pair;
//! * deleting both seeded notes does not bring them back on the next open;
//! * the tutorial's `[[欢迎使用 Z-Notes]]` is indexed immediately;
//! * both bodies stay inside the Markdown surface the editor round-trips.
//!
//! ## Why there is no `parse → serialize` call in this file
//!
//! The byte-for-byte Markdown serializer is TypeScript
//! (`apps/desktop/src/lib/features/editor/md/serialize.ts`), and the Rust
//! Markdown module only *parses* metadata (frontmatter, headings, wiki links).
//! `cargo test` cannot drive the TypeScript bridge, so the last two tests take
//! the fallback the task allows: they parse each body with the real Rust parser,
//! pin every construct the tutorial claims to demonstrate, and reject the
//! syntaxes outside the verified round-trip corpus (footnotes, raw HTML,
//! custom containers, highlight/math). The bodies themselves only use shapes
//! already covered byte-for-byte by the shared `fixtures/md` corpus, which the
//! frontend suite runs on every open.

use std::path::Path;

use rusqlite::Connection;

use znotes_core::db;
use znotes_core::md::parse_document;
use znotes_core::note::{self, NoteQuery, NoteSort};
use znotes_core::seed::{
    self, SeedOutcome, TUTORIAL_BODY, TUTORIAL_TITLE, WELCOME_BODY, WELCOME_TITLE,
};

/* -------------------------------------------------------------------------- */
/* Fixtures                                                                    */
/* -------------------------------------------------------------------------- */

fn mem_db() -> Connection {
    db::open_db(Path::new(":memory:")).unwrap()
}

fn live_note_count(conn: &Connection) -> i64 {
    conn.query_row(
        "SELECT COUNT(*) FROM nodes WHERE type = 'note' AND deleted = 0",
        [],
        |row| row.get(0),
    )
    .unwrap()
}

/// Total `nodes` rows, soft-deleted included — the gate the seed now uses.
fn node_count(conn: &Connection) -> i64 {
    conn.query_row("SELECT COUNT(*) FROM nodes", [], |row| row.get(0))
        .unwrap()
}

/// Titles in the requested list order.
fn titles(conn: &Connection, sort: NoteSort, desc: bool) -> Vec<String> {
    note::list_notes(
        conn,
        &NoteQuery {
            sort,
            desc,
            limit: 50,
            cursor: None,
        },
    )
    .unwrap()
    .notes
    .into_iter()
    .map(|summary| summary.title)
    .collect()
}

/// `(sort, updated_at)` for one node, read straight from the `nodes` row.
fn sort_and_updated(conn: &Connection, id: i64) -> (i64, String) {
    conn.query_row(
        "SELECT sort, updated_at FROM nodes WHERE id = ?1",
        [id],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )
    .unwrap()
}

/* -------------------------------------------------------------------------- */
/* Empty vault                                                                 */
/* -------------------------------------------------------------------------- */

#[test]
fn an_empty_vault_gets_welcome_then_tutorial() {
    let conn = mem_db();
    let outcome = seed::seed_if_empty(&conn).unwrap();
    let SeedOutcome::Seeded {
        welcome_id,
        tutorial_id,
    } = outcome
    else {
        panic!("an empty vault must be seeded, got {outcome:?}");
    };

    // Both notes are roots, and the welcome note sorts first.
    let welcome = note::get_note(&conn, welcome_id).unwrap();
    let tutorial = note::get_note(&conn, tutorial_id).unwrap();
    assert_eq!(welcome.node.title, WELCOME_TITLE);
    assert_eq!(tutorial.node.title, TUTORIAL_TITLE);
    assert_eq!(welcome.node.parent_id, None);
    assert_eq!(tutorial.node.parent_id, None);
    assert!(
        welcome.node.sort < tutorial.node.sort,
        "welcome ({}) must sort before tutorial ({}) in the tree",
        welcome.node.sort,
        tutorial.node.sort
    );
    // Default list order is "recently updated, newest first".
    assert_eq!(
        titles(&conn, NoteSort::Updated, true),
        [WELCOME_TITLE, TUTORIAL_TITLE]
    );
    assert_eq!(live_note_count(&conn), 2);

    // Each note has the exact shape `blocksToMarkdown` expects: one Markdown
    // paragraph holding the whole body, so opening the note is lossless.
    assert_eq!(welcome.blocks.len(), 1);
    assert_eq!(welcome.blocks[0].block_type, "paragraph");
    assert_eq!(welcome.blocks[0].content, WELCOME_BODY);
    assert_eq!(tutorial.blocks.len(), 1);
    assert_eq!(tutorial.blocks[0].block_type, "paragraph");
    assert_eq!(tutorial.blocks[0].content, TUTORIAL_BODY);
}

#[test]
fn both_list_orders_put_welcome_first() {
    let conn = mem_db();
    let SeedOutcome::Seeded {
        welcome_id,
        tutorial_id,
    } = seed::seed_if_empty(&conn).unwrap()
    else {
        panic!("expected a seeded vault");
    };

    // Two orders, read straight off the `nodes` rows:
    // * tree view is ascending `sort` — welcome must be smaller;
    // * default list is descending `updated_at` — welcome must be newer.
    let (welcome_sort, welcome_updated) = sort_and_updated(&conn, welcome_id);
    let (tutorial_sort, tutorial_updated) = sort_and_updated(&conn, tutorial_id);
    assert!(
        welcome_sort < tutorial_sort,
        "tree order: welcome sort {welcome_sort} must be less than tutorial sort {tutorial_sort}"
    );
    assert!(
        welcome_updated > tutorial_updated,
        "list order: welcome updated_at {welcome_updated} must be newer than \
         tutorial updated_at {tutorial_updated}"
    );

    // And the default list really renders that order.
    assert_eq!(
        titles(&conn, NoteSort::Updated, true),
        [WELCOME_TITLE, TUTORIAL_TITLE]
    );
}

/* -------------------------------------------------------------------------- */
/* Skip rules                                                                  */
/* -------------------------------------------------------------------------- */

#[test]
fn a_vault_with_one_note_is_skipped() {
    let conn = mem_db();
    let existing = note::create_note(&conn, None, "已有笔记", Some("body"))
        .unwrap()
        .node
        .id;

    let outcome = seed::seed_if_empty(&conn).unwrap();
    assert_eq!(outcome, SeedOutcome::Skipped { existing_notes: 1 });

    // Nothing was added, removed or renamed.
    assert_eq!(titles(&conn, NoteSort::Updated, true), ["已有笔记"]);
    assert_eq!(live_note_count(&conn), 1);
    assert!(note::get_note(&conn, existing).is_ok());
}

#[test]
fn deleting_both_seeded_notes_does_not_bring_them_back() {
    let conn = mem_db();
    let SeedOutcome::Seeded {
        welcome_id,
        tutorial_id,
    } = seed::seed_if_empty(&conn).unwrap()
    else {
        panic!("expected a seeded vault");
    };

    // Soft-delete both notes: they move to the trash but their rows remain.
    conn.execute(
        "UPDATE nodes SET deleted = 1 WHERE id IN (?1, ?2)",
        [welcome_id, tutorial_id],
    )
    .unwrap();
    assert_eq!(live_note_count(&conn), 0);

    // The gate counts every `nodes` row (soft-deleted included), so the vault is
    // "not new" and the pair must not be re-created on the next open.
    let outcome = seed::seed_if_empty(&conn).unwrap();
    assert_eq!(outcome, SeedOutcome::Skipped { existing_notes: 2 });
    assert_eq!(node_count(&conn), 2, "the trash rows must not be replaced");
    assert_eq!(live_note_count(&conn), 0, "nothing came back to the list");
    assert!(titles(&conn, NoteSort::Updated, true).is_empty());
}

#[test]
fn repeated_calls_do_not_duplicate_the_pair() {
    let conn = mem_db();
    assert!(matches!(
        seed::seed_if_empty(&conn).unwrap(),
        SeedOutcome::Seeded { .. }
    ));

    let welcome_before = note::list_notes(
        &conn,
        &NoteQuery {
            sort: NoteSort::Created,
            desc: false,
            limit: 50,
            cursor: None,
        },
    )
    .unwrap()
    .notes
    .into_iter()
    .find(|summary| summary.title == WELCOME_TITLE)
    .unwrap();

    let second = seed::seed_if_empty(&conn).unwrap();
    assert_eq!(second, SeedOutcome::Skipped { existing_notes: 2 });
    assert_eq!(live_note_count(&conn), 2);
    assert_eq!(
        titles(&conn, NoteSort::Updated, true),
        [WELCOME_TITLE, TUTORIAL_TITLE]
    );

    let welcome_after = note::list_notes(
        &conn,
        &NoteQuery {
            sort: NoteSort::Created,
            desc: false,
            limit: 50,
            cursor: None,
        },
    )
    .unwrap()
    .notes
    .into_iter()
    .find(|summary| summary.title == WELCOME_TITLE)
    .unwrap();
    assert_eq!(
        welcome_after.updated_at, welcome_before.updated_at,
        "a skipped seed must not touch the existing note"
    );
}

/* -------------------------------------------------------------------------- */
/* Link index                                                                  */
/* -------------------------------------------------------------------------- */

#[test]
fn the_tutorial_link_resolves_to_the_welcome_note() {
    let conn = mem_db();
    let SeedOutcome::Seeded {
        welcome_id,
        tutorial_id,
    } = seed::seed_if_empty(&conn).unwrap()
    else {
        panic!("expected a seeded vault");
    };

    let backlinks = znotes_core::index::backlinks::backlinks(&conn, welcome_id).unwrap();
    assert_eq!(backlinks.len(), 1, "the welcome note has one backlink");
    assert_eq!(backlinks[0].note_id, tutorial_id);
    assert_eq!(backlinks[0].target, WELCOME_TITLE);

    let unresolved = znotes_core::index::backlinks::unresolved_links(&conn, tutorial_id).unwrap();
    assert!(
        unresolved.is_empty(),
        "every seeded link must resolve: {unresolved:?}"
    );
}

/* -------------------------------------------------------------------------- */
/* Markdown surface                                                            */
/* -------------------------------------------------------------------------- */

/// Reject syntax outside the editor's verified round-trip corpus.
fn assert_supported_markdown(name: &str, body: &str) {
    assert!(!body.contains('\r'), "{name}: use LF line endings");
    assert!(!body.contains('\t'), "{name}: no tabs");
    // Footnotes, custom containers, Obsidian comments, highlight, inline
    // footnotes, math delimiters — none are covered by the fixture corpus.
    for banned in ["[^", ":::", "%%", "^[", "$$", "=="] {
        assert!(
            !body.contains(banned),
            "{name}: unsupported syntax {banned:?} in the seeded body"
        );
    }
    // Block quotes use `>`, so raw HTML is excluded by the opening angle only.
    assert!(!body.contains('<'), "{name}: raw HTML is not allowed");
}

#[test]
fn welcome_body_parses_and_covers_the_required_topics() {
    assert_supported_markdown("welcome", WELCOME_BODY);

    let doc = parse_document(WELCOME_BODY);
    assert!(
        !doc.frontmatter.is_present(),
        "a note body must not smuggle a frontmatter block"
    );
    assert!(
        doc.links.is_empty(),
        "the `[[` shortcut is inline code, not a link: {:?}",
        doc.links
    );
    let levels: Vec<u8> = doc.outline.iter().map(|heading| heading.level).collect();
    assert_eq!(levels, [1, 2, 2]);
    assert_eq!(doc.outline[0].text, WELCOME_TITLE);

    for needle in [
        "3 秒找到任何笔记",
        "本地优先",
        "不需要联网",
        "Markdown 保存",
        "导出/导入",
        "Ctrl+P",
        "Ctrl+Shift+P",
        "Ctrl+Alt+L",
        "Ctrl+Alt+E",
        "`[[`",
        "新建笔记",
        "搜索",
    ] {
        assert!(
            WELCOME_BODY.contains(needle),
            "welcome is missing {needle:?}"
        );
    }
}

#[test]
fn tutorial_body_parses_and_demonstrates_every_required_construct() {
    assert_supported_markdown("tutorial", TUTORIAL_BODY);

    let doc = parse_document(TUTORIAL_BODY);
    assert!(!doc.frontmatter.is_present());
    assert_eq!(doc.outline[0].level, 1);
    assert_eq!(doc.outline[0].text, TUTORIAL_TITLE);
    let levels: Vec<u8> = doc.outline.iter().map(|heading| heading.level).collect();
    assert_eq!(
        levels.iter().filter(|level| **level == 1).count(),
        1,
        "one title heading: {levels:?}"
    );
    assert!(
        levels.iter().filter(|level| **level == 2).count() >= 6,
        "the tutorial needs a section per construct: {levels:?}"
    );
    assert_eq!(
        doc.links.len(),
        1,
        "exactly one wiki link, to the welcome note: {:?}",
        doc.links
    );
    assert_eq!(doc.links[0].target, WELCOME_TITLE);

    for needle in [
        "# 使用教程（随便改）",
        "## 标题层级",
        "- 无序列表",
        "1. 有序列表第一项",
        "- [x] 已完成的任务",
        "- [ ] 还没做的任务",
        "> 引用一段话。",
        "```js",
        "| 语法 | 作用 |",
        "| --- | --- |",
        "**粗体**",
        "*斜体*",
        "`行内代码`",
        "](https://commonmark.org/help/)",
        "[[欢迎使用 Z-Notes]]",
        "## 双链",
        "## 标签",
        "「标签」面板",
        "普通文本",
        "附件",
        "搜索",
        "这篇笔记可以随便改，改坏了新建一篇即可",
    ] {
        assert!(
            TUTORIAL_BODY.contains(needle),
            "tutorial is missing {needle:?}"
        );
    }
}
