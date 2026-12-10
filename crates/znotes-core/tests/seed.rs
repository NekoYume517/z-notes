//! Integration tests for first-run vault seeding (N78).
//!
//! [`znotes_core::seed::seed_if_empty`] is the only writer here; the desktop
//! `open_vault` command calls it right after the migrations run. The tests pin
//! the contract:
//!
//! * an empty vault gets exactly the welcome and tutorial notes, welcome first;
//! * a vault that already holds a live note is left untouched;
//! * repeated calls never duplicate the pair;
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

/// Titles in creation order, which is what the note list shows by default.
fn titles(conn: &Connection) -> Vec<String> {
    note::list_notes(
        conn,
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
    .map(|summary| summary.title)
    .collect()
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
        "welcome ({}) must sort before tutorial ({})",
        welcome.node.sort,
        tutorial.node.sort
    );
    assert_eq!(titles(&conn), [WELCOME_TITLE, TUTORIAL_TITLE]);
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
    assert_eq!(titles(&conn), ["已有笔记"]);
    assert_eq!(live_note_count(&conn), 1);
    assert!(note::get_note(&conn, existing).is_ok());
}

#[test]
fn soft_deleted_notes_do_not_count_as_content() {
    let conn = mem_db();
    let deleted = note::create_note(&conn, None, "删掉的笔记", Some("body"))
        .unwrap()
        .node
        .id;
    conn.execute("UPDATE nodes SET deleted = 1 WHERE id = ?1", [deleted])
        .unwrap();

    // The gate is "no *live* note", so a vault whose only note is in the trash
    // is still empty and gets the pair. This is the documented trade-off of
    // using emptiness instead of a seeded marker: deleting both seeded notes
    // makes the next open seed them again.
    let outcome = seed::seed_if_empty(&conn).unwrap();
    assert!(
        matches!(outcome, SeedOutcome::Seeded { .. }),
        "got {outcome:?}"
    );
    assert_eq!(titles(&conn), [WELCOME_TITLE, TUTORIAL_TITLE]);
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
    assert_eq!(titles(&conn), [WELCOME_TITLE, TUTORIAL_TITLE]);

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
        "#教程 #入门",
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
