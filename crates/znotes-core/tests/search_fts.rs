//! Integration tests for the dual-index FTS5 search (N11).
//!
//! Every case runs against a freshly migrated, file-backed database so the FTS
//! triggers, the migration's `rebuild`, and the routing rule all exercise the
//! real schema. The routing rule itself is unit-tested in
//! `crates/znotes-core/src/search/route.rs`; here we prove the indexes and the
//! query engine agree with it.

use rusqlite::{params, Connection};
use tempfile::tempdir;
use znotes_core::db::{open_db, LATEST_VERSION};
use znotes_core::note;
use znotes_core::search::{self, route_query, MatchKind, SearchMode};

fn temp_db() -> (tempfile::TempDir, Connection) {
    let dir = tempdir().unwrap();
    let conn = open_db(dir.path().join(".znotes").join("index.db")).unwrap();
    (dir, conn)
}

/// Create a note with a title and a single body block.
fn note_with_body(conn: &Connection, title: &str, body: &str) -> i64 {
    let created = note::create_note(conn, None, title, Some(body)).unwrap();
    created.node.id
}

/// Assign tags through the same attribute layout the tag service uses.
fn assign_tags(conn: &Connection, node_id: i64, tags: &[&str]) {
    conn.execute(
        "INSERT OR IGNORE INTO attributes (uid, name, type, options) \
         VALUES ('tags-attr', 'tags', 'multiselect', '[]')",
        [],
    )
    .unwrap();
    let attribute_id: i64 = conn
        .query_row("SELECT id FROM attributes WHERE name = 'tags'", [], |row| {
            row.get(0)
        })
        .unwrap();
    let encoded = format!(
        "[{}]",
        tags.iter()
            .map(|tag| format!("\"{tag}\""))
            .collect::<Vec<_>>()
            .join(",")
    );
    conn.execute(
        "INSERT INTO node_attr_values (node_id, attribute_id, value) VALUES (?1, ?2, ?3) \
         ON CONFLICT(node_id, attribute_id) DO UPDATE SET value = excluded.value",
        params![node_id, attribute_id, encoded],
    )
    .unwrap();
}

fn hit_ids(page: &search::SearchPage) -> Vec<i64> {
    page.hits.iter().map(|hit| hit.node_id).collect()
}

/// Insert a node directly (no initial block), firing the FTS triggers.
fn insert_node(conn: &Connection, uid: &str, node_type: &str, title: &str, deleted: i64) -> i64 {
    conn.execute(
        "INSERT INTO nodes (uid, type, title, deleted) VALUES (?1, ?2, ?3, ?4)",
        params![uid, node_type, title, deleted],
    )
    .unwrap();
    conn.last_insert_rowid()
}

/// Insert a block directly, firing the FTS triggers.
fn insert_block(conn: &Connection, uid: &str, node_id: i64, content: &str) -> i64 {
    conn.execute(
        "INSERT INTO blocks (uid, node_id, type, content) VALUES (?1, ?2, 'paragraph', ?3)",
        params![uid, node_id, content],
    )
    .unwrap();
    conn.last_insert_rowid()
}

#[test]
fn migration_installs_six_fts_tables_and_syncs_them() {
    let (_dir, conn) = temp_db();

    let mut stmt = conn
        .prepare(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE '%fts%' \
             ORDER BY name",
        )
        .unwrap();
    let tables: Vec<String> = stmt
        .query_map([], |row| row.get(0))
        .unwrap()
        .collect::<rusqlite::Result<_>>()
        .unwrap();
    for expected in [
        "blocks_fts",
        "blocks_fts_bigram",
        "blocks_fts_trigram",
        "nodes_fts",
        "nodes_fts_bigram",
        "nodes_fts_trigram",
    ] {
        assert!(
            tables.iter().any(|table| table == expected),
            "missing {expected}; have {tables:?}"
        );
    }

    // Insert through the base tables; the triggers must index the new row.
    let id = note_with_body(&conn, "Trigger Sync", "body mentions zebra");
    let page = search::search(&conn, "zebra", 10, None).unwrap();
    assert_eq!(hit_ids(&page), vec![id]);
    assert_eq!(page.hits[0].matched, MatchKind::Body);

    // Updating the source column re-indexes it (old term gone, new one found).
    conn.execute(
        "UPDATE blocks SET content = 'body mentions yak' WHERE node_id = ?1",
        [id],
    )
    .unwrap();
    assert!(search::search(&conn, "zebra", 10, None)
        .unwrap()
        .hits
        .is_empty());
    assert_eq!(
        hit_ids(&search::search(&conn, "yak", 10, None).unwrap()),
        vec![id]
    );

    // Deleting the node cascades to its blocks; both mirrors must drop it.
    conn.execute("DELETE FROM nodes WHERE id = ?1", [id])
        .unwrap();
    assert!(search::search(&conn, "yak", 10, None)
        .unwrap()
        .hits
        .is_empty());
    assert!(search::search(&conn, "Trigger", 10, None)
        .unwrap()
        .hits
        .is_empty());
}

#[test]
fn migration_rebuilds_index_for_rows_that_pre_existed() {
    let dir = tempdir().unwrap();
    let path = dir.path().join(".znotes").join("index.db");
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();

    // Build a v1-only database by hand, insert rows, then migrate to v2.
    {
        let mut conn = Connection::open(&path).unwrap();
        conn.execute_batch(znotes_core::db::schema::SCHEMA_V1)
            .unwrap();
        conn.execute_batch(
            "CREATE TABLE schema_version (version INTEGER PRIMARY KEY, \
             applied_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))); \
             INSERT INTO schema_version (version) VALUES (1);",
        )
        .unwrap();
        conn.execute(
            "INSERT INTO nodes (uid, type, title) VALUES ('legacy-uid', 'note', 'Legacy Rebuild')",
            [],
        )
        .unwrap();
        let node_id = conn.last_insert_rowid();
        conn.execute(
            "INSERT INTO blocks (uid, node_id, type, content) \
             VALUES ('legacy-block', ?1, 'paragraph', 'archived pineapple text')",
            [node_id],
        )
        .unwrap();
        znotes_core::db::migrate::migrate(&mut conn).unwrap();
        assert_eq!(
            znotes_core::db::current_version(&conn).unwrap(),
            LATEST_VERSION
        );
    }

    let conn = open_db(&path).unwrap();
    let title_hits = search::search(&conn, "Legacy", 10, None).unwrap();
    assert_eq!(title_hits.hits.len(), 1);
    assert_eq!(title_hits.hits[0].matched, MatchKind::Title);
    let body_hits = search::search(&conn, "pineapple", 10, None).unwrap();
    assert_eq!(body_hits.hits.len(), 1);
    assert_eq!(body_hits.hits[0].matched, MatchKind::Body);
}

#[test]
fn short_queries_route_to_prefix_and_match_word_starts() {
    let (_dir, conn) = temp_db();
    let alpha = note_with_body(&conn, "Alpha report", "unrelated");
    let beta = note_with_body(&conn, "Beta report", "unrelated");

    let routed = route_query("al").unwrap();
    assert_eq!(routed.mode, SearchMode::Prefix);

    let page = search::search(&conn, "al", 10, None).unwrap();
    assert_eq!(page.mode, SearchMode::Prefix);
    assert_eq!(hit_ids(&page), vec![alpha]);
    assert_ne!(hit_ids(&page), vec![beta]);
}

#[test]
fn long_queries_route_to_trigram_and_match_substrings() {
    let (_dir, conn) = temp_db();
    let id = note_with_body(&conn, "Ordinary title", "the infallible marker lives here");

    let routed = route_query("fallib").unwrap();
    assert_eq!(routed.mode, SearchMode::Substring);

    let page = search::search(&conn, "fallib", 10, None).unwrap();
    assert_eq!(page.mode, SearchMode::Substring);
    assert_eq!(hit_ids(&page), vec![id]);
    assert!(page.hits[0].snippet.contains("[fallib"));
}

#[test]
fn cjk_queries_route_by_length_and_match_substrings() {
    let (_dir, conn) = temp_db();
    let long = note_with_body(&conn, "中文搜索引擎笔记", "正文无关");
    let short = note_with_body(&conn, "搜索技巧", "正文无关");

    // Three or more Han characters: trigram matches a substring of the title.
    let page = search::search(&conn, "中文搜索", 10, None).unwrap();
    assert_eq!(page.mode, SearchMode::Substring);
    assert_eq!(hit_ids(&page), vec![long]);

    // Two Han characters: the bigram index answers, so the pair matches both a
    // token start (`搜索技巧`) and the middle of a longer run
    // (`中文搜索引擎笔记`), which `unicode61` alone could not do.
    let page = search::search(&conn, "搜索", 10, None).unwrap();
    assert_eq!(page.mode, SearchMode::Bigram);
    let mut hits = hit_ids(&page);
    hits.sort_unstable();
    let mut expected = vec![long, short];
    expected.sort_unstable();
    assert_eq!(hits, expected);
    assert!(page.hits.iter().all(|hit| hit.snippet.contains("[搜索]")));
}

#[test]
fn titles_rank_before_tags_and_tags_before_body() {
    let (_dir, conn) = temp_db();
    let body_only = note_with_body(&conn, "Unrelated A", "needle in the body");
    let tagged = note_with_body(&conn, "Unrelated B", "no match here");
    assign_tags(&conn, tagged, &["work/needle"]);
    let title_hit = note_with_body(&conn, "Needle handbook", "no match here");

    let page = search::search(&conn, "needle", 10, None).unwrap();
    assert_eq!(hit_ids(&page), vec![title_hit, tagged, body_only]);
    let kinds: Vec<MatchKind> = page.hits.iter().map(|hit| hit.matched).collect();
    assert_eq!(
        kinds,
        vec![MatchKind::Title, MatchKind::Tag, MatchKind::Body]
    );
    assert_eq!(page.hits[1].snippet, "#work/needle");
}

#[test]
fn a_note_matched_twice_appears_once_in_the_earliest_tier() {
    let (_dir, conn) = temp_db();
    let id = note_with_body(&conn, "Doubled needle", "needle again in the body");
    assign_tags(&conn, id, &["needle"]);

    let page = search::search(&conn, "needle", 10, None).unwrap();
    assert_eq!(hit_ids(&page), vec![id]);
    assert_eq!(page.hits[0].matched, MatchKind::Title);
}

#[test]
fn multi_term_matches_across_title_and_body() {
    let (_dir, conn) = temp_db();
    let split = note_with_body(&conn, "Alpha title", "beta lives in the body");
    let only_alpha = note_with_body(&conn, "Alpha only", "nothing else here");

    let page = search::search(&conn, "alpha beta", 10, None).unwrap();
    assert_eq!(hit_ids(&page), vec![split]);
    assert_eq!(page.hits[0].matched, MatchKind::Title);
    assert!(
        page.hits[0].snippet.contains("[Alpha]"),
        "snippet was {:?}",
        page.hits[0].snippet
    );
    assert!(!hit_ids(&page).contains(&only_alpha));
}

#[test]
fn multi_term_matches_across_blocks_of_one_note() {
    let (_dir, conn) = temp_db();
    let id = note_with_body(&conn, "Cross block", "alpha in the first block");
    insert_block(&conn, "second-block", id, "beta in the second block");

    let page = search::search(&conn, "alpha beta", 10, None).unwrap();
    assert_eq!(hit_ids(&page), vec![id]);
    assert_eq!(page.hits[0].matched, MatchKind::Body);
    let snippet = &page.hits[0].snippet;
    assert!(
        snippet.contains("[alpha]") || snippet.contains("[beta]"),
        "snippet was {snippet:?}"
    );
}

#[test]
fn multi_term_orders_title_then_tag_then_body() {
    let (_dir, conn) = temp_db();
    let body_only = note_with_body(&conn, "Body only", "alpha and beta together");
    let tagged = note_with_body(&conn, "Tag only", "alpha only body");
    assign_tags(&conn, tagged, &["beta-tag"]);
    let title_hit = note_with_body(&conn, "Alpha beta title", "no match here");

    let page = search::search(&conn, "alpha beta", 10, None).unwrap();
    assert_eq!(hit_ids(&page), vec![title_hit, tagged, body_only]);
    let kinds: Vec<MatchKind> = page.hits.iter().map(|hit| hit.matched).collect();
    assert_eq!(
        kinds,
        vec![MatchKind::Title, MatchKind::Tag, MatchKind::Body]
    );
    assert_eq!(page.hits[1].snippet, "#beta-tag");
}

#[test]
fn multibyte_terms_are_matched_without_dropping_notes() {
    let (_dir, conn) = temp_db();
    let id = note_with_body(&conn, "中文标题 alpha", "正文包含 beta 和搜索引擎");
    let page = search::search(&conn, "alpha beta", 10, None).unwrap();
    assert_eq!(hit_ids(&page), vec![id]);
}

#[test]
fn overlapping_terms_do_not_repeat_snippet_text() {
    let (_dir, conn) = temp_db();
    note_with_body(&conn, "C++ and a.b", "unrelated body");

    let page = search::search(&conn, "a AND b", 10, None).unwrap();
    assert_eq!(page.hits.len(), 1);
    assert_eq!(page.hits[0].snippet, "C++ [and] [a].[b]");
}

#[test]
fn prefix_queries_highlight_whole_words() {
    let (_dir, conn) = temp_db();
    note_with_body(&conn, "please use the search engine", "unrelated body");

    let page = search::search(&conn, "se", 10, None).unwrap();
    assert_eq!(page.hits[0].snippet, "please use the [search] engine");
}

#[test]
fn deleted_and_non_note_rows_are_excluded() {
    let (_dir, conn) = temp_db();
    let live = note_with_body(&conn, "Keep me", "shared token");
    let doomed = note_with_body(&conn, "Drop me", "shared token");
    conn.execute("UPDATE nodes SET deleted = 1 WHERE id = ?1", [doomed])
        .unwrap();
    conn.execute(
        "INSERT INTO nodes (uid, type, title) VALUES ('folder-uid', 'folder', 'Token folder')",
        [],
    )
    .unwrap();

    let page = search::search(&conn, "token", 10, None).unwrap();
    assert_eq!(hit_ids(&page), vec![live]);
}

#[test]
fn a_full_batch_of_filtered_titles_does_not_hide_live_results() {
    let (_dir, conn) = temp_db();

    // More filtered title rows than one candidate batch, all ranking above the
    // live note (shorter titles with a repeated term). The previous code gave
    // up as soon as the first batch yielded no additions.
    for index in 0..200 {
        insert_node(
            &conn,
            &format!("deleted-{index}"),
            "note",
            "needle needle needle needle",
            1,
        );
    }
    for index in 0..200 {
        insert_node(
            &conn,
            &format!("folder-{index}"),
            "folder",
            "needle needle needle needle",
            0,
        );
    }
    let live = insert_node(&conn, "live-title", "note", "needle live result", 0);

    let page = search::search(&conn, "needle", 10, None).unwrap();
    assert_eq!(hit_ids(&page), vec![live]);
    assert_eq!(page.hits[0].matched, MatchKind::Title);
}

#[test]
fn a_full_batch_of_filtered_blocks_does_not_hide_live_results() {
    let (_dir, conn) = temp_db();

    // 360 filtered blocks (more than one candidate batch) ahead of the live
    // block in BM25 order; the body tier used to stop at the first empty batch.
    for index in 0..120 {
        let note = insert_node(
            &conn,
            &format!("deleted-body-{index}"),
            "note",
            &format!("Gone {index}"),
            1,
        );
        insert_block(
            &conn,
            &format!("deleted-block-{index}"),
            note,
            "needle needle needle needle",
        );
    }
    let live = insert_node(&conn, "live-body", "note", "Live body", 0);
    insert_block(
        &conn,
        "live-block",
        live,
        "needle live body content with more words",
    );

    let page = search::search(&conn, "needle", 10, None).unwrap();
    assert_eq!(hit_ids(&page), vec![live]);
    assert_eq!(page.hits[0].matched, MatchKind::Body);
}

#[test]
fn a_folder_title_batch_does_not_starve_body_results() {
    let (_dir, conn) = temp_db();
    for index in 0..200 {
        insert_node(
            &conn,
            &format!("folder-body-{index}"),
            "folder",
            "needle folder",
            0,
        );
    }
    let live = note_with_body(&conn, "Unrelated", "needle lives in this body");

    let page = search::search(&conn, "needle", 10, None).unwrap();
    assert_eq!(hit_ids(&page), vec![live]);
    assert_eq!(page.hits[0].matched, MatchKind::Body);
}

/// The documented upper bound of the filtered-row over-fetch (N61).
///
/// Filtering `deleted = 0 AND type = 'note'` happens *after* the FTS pass, so a
/// run of filtered rows that all outrank the live matches is retried once at
/// `OVERFETCH_MAX` (= [`search::MAX_CURSOR`] + [`search::MAX_LIMIT`] + 1 =
/// `10_401`). Exactly that many filtered rows ahead of a live note exhausts the
/// window, so the live note is unreachable and the page is empty. This pins the
/// current contract — pushing the predicate into the FTS query would fix it but
/// re-introduces a per-candidate join that costs ~5x on a 10k vault (see the
/// module docs) — so a future change cannot silently treat it as a new bug.
#[test]
fn deleted_prefix_beyond_overfetch_max_hides_live_results() {
    let (_dir, conn) = temp_db();

    // One more filtered row than the over-fetch ceiling. A high term frequency
    // keeps every one of them ranked above the single-occurrence live note.
    let overfetch_max = search::MAX_CURSOR + search::MAX_LIMIT as usize + 1;
    assert_eq!(overfetch_max, 10_401, "ceiling drifted from the docs");

    let transaction = conn.unchecked_transaction().unwrap();
    let filtered_title = "needle ".repeat(16);
    for index in 0..overfetch_max {
        transaction
            .execute(
                "INSERT INTO nodes (uid, type, title, deleted) \
                 VALUES (?1, 'note', ?2, 1)",
                params![format!("deleted-overflow-{index}"), filtered_title],
            )
            .unwrap();
    }
    // A live note that matches too, but ranks below the filtered prefix.
    transaction
        .execute(
            "INSERT INTO nodes (uid, type, title, deleted) \
             VALUES ('live-beyond-ceiling', 'note', 'needle live result', 0)",
            [],
        )
        .unwrap();
    transaction.commit().unwrap();

    let page = search::search(&conn, "needle", 10, None).unwrap();
    assert!(
        page.hits.is_empty(),
        "expected the live note past the ceiling to be shadowed, got {:?}",
        hit_ids(&page)
    );
    assert!(!page.has_more);
    assert!(page.next_cursor.is_none());
}

/// Sibling of the ceiling test: one fewer filtered row and the live note is
/// reachable again, so the boundary is exactly `OVERFETCH_MAX`.
#[test]
fn a_live_result_at_the_overfetch_ceiling_is_still_found() {
    let (_dir, conn) = temp_db();

    let overfetch_max = search::MAX_CURSOR + search::MAX_LIMIT as usize + 1;
    let transaction = conn.unchecked_transaction().unwrap();
    let filtered_title = "needle ".repeat(16);
    for index in 0..(overfetch_max - 1) {
        transaction
            .execute(
                "INSERT INTO nodes (uid, type, title, deleted) \
                 VALUES (?1, 'note', ?2, 1)",
                params![format!("deleted-just-under-{index}"), filtered_title],
            )
            .unwrap();
    }
    transaction
        .execute(
            "INSERT INTO nodes (uid, type, title, deleted) \
             VALUES ('live-at-ceiling', 'note', 'needle live result', 0)",
            [],
        )
        .unwrap();
    transaction.commit().unwrap();

    let page = search::search(&conn, "needle", 10, None).unwrap();
    assert_eq!(
        hit_ids(&page).len(),
        1,
        "the live note one row under the ceiling should be reachable"
    );
    assert_eq!(page.hits[0].matched, MatchKind::Title);
}


#[test]
fn tail_pagination_stops_cleanly_and_returns_every_addressable_hit() {
    let (_dir, conn) = temp_db();
    let transaction = conn.unchecked_transaction().unwrap();
    for index in 0..12_000 {
        transaction
            .execute(
                "INSERT INTO nodes (uid, type, title) VALUES (?1, 'note', 'Tail target')",
                params![format!("tail-{index}")],
            )
            .unwrap();
    }
    transaction.commit().unwrap();

    let limit = 50u32;
    let mut cursor: Option<String> = None;
    let mut seen = std::collections::HashSet::new();
    loop {
        let page = search::search(&conn, "Tail target", limit, cursor.as_deref())
            .unwrap_or_else(|error| panic!("page at cursor {cursor:?} failed: {error}"));
        for id in hit_ids(&page) {
            assert!(seen.insert(id), "hit {id} returned twice");
        }
        match page.next_cursor {
            Some(next) => {
                assert!(page.has_more);
                assert!(
                    next.parse::<usize>().unwrap() <= search::MAX_CURSOR,
                    "engine handed out an unusable cursor {next}"
                );
                cursor = Some(next);
            }
            None => {
                assert!(!page.has_more);
                break;
            }
        }
    }

    // 12k hits exceed the supported depth; every hit the engine can address
    // (MAX_CURSOR plus one final page) is returned exactly once.
    let expected = 12_000usize.min(search::MAX_CURSOR + limit as usize);
    assert_eq!(seen.len(), expected);
}

#[test]
fn paging_walks_every_hit_once_and_reports_has_more() {
    let (_dir, conn) = temp_db();
    let mut created = Vec::new();
    for index in 0..7 {
        created.push(note_with_body(
            &conn,
            &format!("Page target {index}"),
            "filler",
        ));
    }

    let mut seen = Vec::new();
    let mut cursor: Option<String> = None;
    let mut pages = 0;
    loop {
        let page = search::search(&conn, "Page target", 3, cursor.as_deref()).unwrap();
        pages += 1;
        assert!(page.hits.len() <= 3);
        seen.extend(hit_ids(&page));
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
    }

    assert_eq!(pages, 3, "7 hits at 3 per page is 3 pages");
    assert_eq!(seen.len(), 7);
    let unique: std::collections::HashSet<i64> = seen.iter().copied().collect();
    assert_eq!(unique.len(), 7, "no hit repeats across pages");
    for id in created {
        assert!(seen.contains(&id));
    }
}

#[test]
fn blank_queries_and_punctuation_return_empty_pages() {
    let (_dir, conn) = temp_db();
    note_with_body(&conn, "Anything", "something");

    for query in ["", "   ", "!!!", "-"] {
        let page = search::search(&conn, query, 10, None).unwrap();
        assert!(page.hits.is_empty(), "query {query:?} should match nothing");
        assert!(!page.has_more);
        assert!(page.next_cursor.is_none());
    }
}

#[test]
fn invalid_inputs_are_rejected() {
    let (_dir, conn) = temp_db();

    assert!(search::search(&conn, "anything", search::MAX_LIMIT + 1, None).is_err());
    assert!(search::search(&conn, "anything", 10, Some("not-a-cursor")).is_err());
    assert!(search::search(
        &conn,
        "anything",
        10,
        Some(&(search::MAX_CURSOR + 1).to_string())
    )
    .is_err());

    // The last valid cursor may be past MAX_OFFSET (one full page) but yields
    // nothing on a small vault; anything up to MAX_CURSOR is accepted.
    let cursors = [
        "999".to_string(),
        search::MAX_OFFSET.to_string(),
        search::MAX_CURSOR.to_string(),
    ];
    for cursor in &cursors {
        let page = search::search(&conn, "anything", 10, Some(cursor)).unwrap();
        assert!(page.hits.is_empty());
        assert!(!page.has_more);
    }
}

#[test]
fn body_literal_brackets_are_escaped_in_snippets() {
    // A note body with a literal `[0]` must not have it read back as a
    // highlight. The renderer escapes literal `[` `]` (`\[` `\]`) so only the
    // genuine matched span is bracketed.
    let (_dir, conn) = temp_db();
    note_with_body(&conn, "Brackets", "the array[0] value here");

    let page = search::search(&conn, "array", 10, None).unwrap();
    assert_eq!(page.hits.len(), 1);
    let snippet = &page.hits[0].snippet;
    assert!(snippet.contains("[array]"), "snippet was {snippet:?}");
    assert!(snippet.contains(r"\[0\]"), "snippet was {snippet:?}");
    assert!(
        !snippet.contains("array[0]"),
        "literal brackets leaked unescaped: {snippet:?}"
    );
}

#[test]
fn snippets_mark_the_matched_span() {
    let (_dir, conn) = temp_db();
    note_with_body(
        &conn,
        "Snippet note",
        "leading words then the extraordinary marker and trailing words",
    );

    let page = search::search(&conn, "extraordinary", 10, None).unwrap();
    assert_eq!(page.hits.len(), 1);
    assert!(
        page.hits[0].snippet.contains("[extraordinary]"),
        "snippet was {:?}",
        page.hits[0].snippet
    );
}

#[test]
fn queries_with_fts_syntax_characters_do_not_error() {
    let (_dir, conn) = temp_db();
    note_with_body(&conn, "C++ and a.b", "paths like src/lib.rs are fine");

    for query in [
        "c++",
        "a.b",
        "\"quoted\"",
        "*",
        "AND",
        "NEAR(a b)",
        "a-b",
        "a:b",
    ] {
        search::search(&conn, query, 10, None)
            .unwrap_or_else(|error| panic!("query {query:?} failed: {error}"));
    }
}

#[test]
fn default_limit_applies_when_zero_is_passed() {
    let (_dir, conn) = temp_db();
    for index in 0..(search::DEFAULT_LIMIT + 5) {
        note_with_body(&conn, &format!("Bulk {index}"), "bulk");
    }

    let page = search::search(&conn, "Bulk", 0, None).unwrap();
    assert_eq!(page.hits.len() as u32, search::DEFAULT_LIMIT);
    assert!(page.has_more);
}

/// 10k-note latency check (N11 contract: p95 ≤ 30 ms).
///
/// Ignored by default because it needs a fixture. Generate one with
/// `node scripts/gen-fixture.mjs <dir> 10000`, then run
///
/// ```text
/// N11_FIXTURE=<dir> cargo test --release -p znotes-core --test search_fts -- --ignored bench_10k --nocapture
/// ```
///
/// Opening the fixture runs migrations 2 and 3, which build all six FTS
/// mirrors in one pass; only then are the queries timed. Queries rotate
/// through prefix, substring, CJK and multi-term shapes. In a release build
/// the p95 gate is enforced; debug builds only print. The N57 two-character
/// CJK gate lives in [`bench_10k_cjk_two_char_p95`].
#[test]
#[ignore = "needs a generated 10k fixture; see the doc comment"]
fn bench_10k_search_p95() {
    let Some(dir) = std::env::var_os("N11_FIXTURE") else {
        eprintln!("N11_FIXTURE is not set; skipping");
        return;
    };
    let path = std::path::Path::new(&dir).join(".znotes").join("index.db");

    let open_started = std::time::Instant::now();
    let conn = open_db(&path).unwrap();
    let open_ms = open_started.elapsed().as_secs_f64() * 1000.0;
    let notes: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM nodes WHERE type = 'note'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    let blocks: i64 = conn
        .query_row("SELECT COUNT(*) FROM blocks", [], |row| row.get(0))
        .unwrap();
    eprintln!("fixture: {notes} notes, {blocks} blocks; open+migrate {open_ms:.1} ms");

    let queries = [
        "se",
        "al",
        "index",
        "search",
        "gamma",
        "lambda",
        "vault",
        "editor",
        "知识",
        "搜索",
        "中文搜索",
        "数据库",
        "索引",
        "note 42",
        "alpha beta",
        "note 9000",
        "markdown",
        "cache",
        "graph",
        "全文",
    ];
    let mut timings = Vec::new();
    // Warm-up pass so the first query does not absorb page-cache effects.
    for query in &queries {
        let _ = search::search(&conn, query, 50, None).unwrap();
    }
    for round in 0..5 {
        for query in &queries {
            let started = std::time::Instant::now();
            let page = search::search(&conn, query, 50, None).unwrap();
            let elapsed = started.elapsed().as_secs_f64() * 1000.0;
            timings.push(elapsed);
            if std::env::var_os("N11_VERBOSE").is_some() {
                eprintln!(
                    "  round {round} {query:?}: {elapsed:.2} ms ({:?}, {} hits)",
                    page.mode,
                    page.hits.len()
                );
            }
            std::hint::black_box(&page);
            if round == 0 && page.hits.is_empty() {
                eprintln!("note: query {query:?} matched nothing");
            }
        }
    }
    timings.sort_by(|a, b| a.partial_cmp(b).unwrap());
    let percentile = |p: f64| timings[((timings.len() - 1) as f64 * p).round() as usize];
    let p50 = percentile(0.50);
    let p95 = percentile(0.95);
    let p99 = percentile(0.99);
    eprintln!(
        "search latency over {} queries: p50 {p50:.2} ms, p95 {p95:.2} ms, p99 {p99:.2} ms, \
         max {:.2} ms",
        timings.len(),
        timings.last().copied().unwrap_or(0.0)
    );

    if !cfg!(debug_assertions) {
        assert!(
            p95 <= 30.0,
            "N11 gate: p95 {p95:.2} ms exceeds 30 ms on {notes} notes"
        );
    }
}

/// N57 gate: 10k-note two-character CJK latency and index-size report.
///
/// Ignored by default; same fixture as [`bench_10k_search_p95`]:
///
/// ```text
/// N11_FIXTURE=<dir> cargo test --release -p znotes-core --test search_fts -- --ignored bench_10k_cjk --nocapture
/// ```
///
/// Only two-character CJK queries are timed, so the bigram path gets its own
/// p95 ≤ 30 ms gate in release builds. The test also checkpoints the WAL and
/// reports the file size plus the pages the two bigram mirrors occupy
/// (`dbstat`), so the storage cost of the index is recorded next to latency.
#[test]
#[ignore = "needs a generated 10k fixture; see the doc comment"]
fn bench_10k_cjk_two_char_p95() {
    let Some(dir) = std::env::var_os("N11_FIXTURE") else {
        eprintln!("N11_FIXTURE is not set; skipping");
        return;
    };
    let path = std::path::Path::new(&dir).join(".znotes").join("index.db");
    let conn = open_db(&path).unwrap();

    let notes: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM nodes WHERE type = 'note'",
            [],
            |row| row.get(0),
        )
        .unwrap();

    // Index size: `dbstat` reports bytes per b-tree, including FTS5 shadow
    // tables (`blocks_fts_bigram_data`, `_idx`, `_content`, …).
    let total_bytes: i64 = conn
        .query_row("SELECT COALESCE(SUM(pgsize), 0) FROM dbstat", [], |row| {
            row.get(0)
        })
        .unwrap();
    let bigram_bytes: i64 = conn
        .query_row(
            "SELECT COALESCE(SUM(pgsize), 0) FROM dbstat WHERE name LIKE '%bigram%'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    let without_bigram = total_bytes - bigram_bytes;
    conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);").ok();
    let file_bytes = std::fs::metadata(&path).map(|meta| meta.len()).unwrap_or(0);
    eprintln!(
        "fixture: {notes} notes; dbstat total {:.1} MiB, bigram {:.1} MiB ({:.1}%), \
         total without bigram {:.1} MiB ({:.2}x); file {:.1} MiB",
        total_bytes as f64 / 1_048_576.0,
        bigram_bytes as f64 / 1_048_576.0,
        bigram_bytes as f64 * 100.0 / total_bytes.max(1) as f64,
        without_bigram as f64 / 1_048_576.0,
        total_bytes as f64 / without_bigram.max(1) as f64,
        file_bytes as f64 / 1_048_576.0,
    );

    let queries = [
        "搜索", "索引", "笔记", "知识", "图谱", "缓存", "查询", "链接", "中文", "内容",
    ];
    for query in &queries {
        let page = search::search(&conn, query, 50, None).unwrap();
        assert_eq!(page.mode, SearchMode::Bigram, "query {query:?}");
        assert!(
            !page.hits.is_empty(),
            "fixture should contain the word {query:?}"
        );
    }

    let mut timings = Vec::new();
    for round in 0..5 {
        for query in &queries {
            let started = std::time::Instant::now();
            let page = search::search(&conn, query, 50, None).unwrap();
            let elapsed = started.elapsed().as_secs_f64() * 1000.0;
            timings.push(elapsed);
            if std::env::var_os("N11_VERBOSE").is_some() {
                eprintln!(
                    "  cjk round {round} {query:?}: {elapsed:.2} ms ({} hits)",
                    page.hits.len()
                );
            }
            std::hint::black_box(&page);
        }
    }
    timings.sort_by(|a, b| a.partial_cmp(b).unwrap());
    let percentile = |p: f64| timings[((timings.len() - 1) as f64 * p).round() as usize];
    let p50 = percentile(0.50);
    let p95 = percentile(0.95);
    let p99 = percentile(0.99);
    eprintln!(
        "two-character CJK latency over {} queries: p50 {p50:.2} ms, p95 {p95:.2} ms, \
         p99 {p99:.2} ms, max {:.2} ms",
        timings.len(),
        timings.last().copied().unwrap_or(0.0)
    );
    if !cfg!(debug_assertions) {
        assert!(
            p95 <= 30.0,
            "N57 gate: two-character CJK p95 {p95:.2} ms exceeds 30 ms on {notes} notes"
        );
    }
}

/// 1 MiB body snippet latency check (N11 contract: ≤ 100 ms per 1 MiB note).
///
/// Ignored by default. Run with
///
/// ```text
/// cargo test --release -p znotes-core --test search_fts -- --ignored bench_1mb
/// ```
///
/// Twenty notes each carry a ~1 MiB paragraph with the needle in the middle;
/// one query matches all twenty. The previous snippet renderer flattened,
/// lowercased and indexed every character of every block, which took seconds.
/// The gate is the per-note cost (total / hits).
#[test]
#[ignore = "1 MiB body latency check; run with --release"]
fn bench_1mb_body_snippet_latency() {
    let (_dir, conn) = temp_db();
    let filler = "filler word ".repeat(87_000); // ~1.0 MiB
    let mid = filler.len() / 2;

    let insert_started = std::time::Instant::now();
    let transaction = conn.unchecked_transaction().unwrap();
    for index in 0..20 {
        transaction
            .execute(
                "INSERT INTO nodes (uid, type, title) VALUES (?1, 'note', ?2)",
                params![format!("big-{index}"), format!("Big note {index}")],
            )
            .unwrap();
        let node_id = transaction.last_insert_rowid();
        let mut content = String::with_capacity(filler.len() + 8);
        content.push_str(&filler[..mid]);
        content.push_str(" needle ");
        content.push_str(&filler[mid..]);
        transaction
            .execute(
                "INSERT INTO blocks (uid, node_id, type, content) VALUES (?1, ?2, 'paragraph', ?3)",
                params![format!("big-block-{index}"), node_id, content],
            )
            .unwrap();
    }
    transaction.commit().unwrap();
    eprintln!(
        "inserted 20 x ~1 MiB blocks in {:.0} ms",
        insert_started.elapsed().as_secs_f64() * 1000.0
    );

    // Warm up page cache and the FTS index before timing.
    let warm = search::search(&conn, "needle", 50, None).unwrap();
    assert_eq!(warm.hits.len(), 20);

    let mut timings = Vec::new();
    for _ in 0..5 {
        let started = std::time::Instant::now();
        let page = search::search(&conn, "needle", 50, None).unwrap();
        let elapsed = started.elapsed().as_secs_f64() * 1000.0;
        assert_eq!(page.hits.len(), 20);
        timings.push(elapsed);
        std::hint::black_box(&page);
    }
    let average = timings.iter().sum::<f64>() / timings.len() as f64;
    let per_note = average / 20.0;
    eprintln!("1 MiB body search: {average:.1} ms for 20 notes ({per_note:.1} ms/note)");
    if !cfg!(debug_assertions) {
        assert!(
            per_note <= 100.0,
            "N11 gate: {per_note:.1} ms per 1 MiB note exceeds 100 ms"
        );
    }
}

/// Multi-term 1 MiB body latency check (N61).
///
/// Ignored by default. Run with
///
/// ```text
/// cargo test --release -p znotes-core --test search_fts -- --ignored bench_1mb_multi_term --nocapture
/// ```
///
/// A multi-term query intersects one posting list per term: `collect_multi_term_hits`
/// scans titles, then bodies, then tags once for each term. The snippet is
/// rendered once per note, but `make_snippet` locates the first match of *each*
/// term by scanning the whole block, so its cost also scales with the term
/// count. Twenty notes each carry a ~1 MiB body containing every term once; the
/// query is run with 1, 2, 4 and 8 terms. For each word count the table reports
/// total latency, the per-note cost, the per-term cost and whether it meets the
/// 100 ms/note budget. Word count 1 is a single-term baseline (it routes to the
/// trigram path, not the multi-term intersection); the table makes the linear
/// growth visible.
#[test]
#[ignore = "multi-term 1 MiB body latency check; run with --release"]
fn bench_1mb_multi_term_latency() {
    let (_dir, conn) = temp_db();
    let all_terms = [
        "alpha", "bravo", "charlie", "delta", "echo", "foxtrot", "golf", "hotel",
    ];

    // Each body is ~1 MiB of filler plus every term once, so any subset of the
    // terms matches all twenty notes.
    let mut body = "filler word ".repeat(84_000); // ~1.0 MiB
    body.push(' ');
    body.push_str(&all_terms.join(" "));

    let insert_started = std::time::Instant::now();
    let transaction = conn.unchecked_transaction().unwrap();
    for index in 0..20 {
        transaction
            .execute(
                "INSERT INTO nodes (uid, type, title) VALUES (?1, 'note', ?2)",
                params![format!("multi-{index}"), format!("Multi note {index}")],
            )
            .unwrap();
        let node_id = transaction.last_insert_rowid();
        transaction
            .execute(
                "INSERT INTO blocks (uid, node_id, type, content) VALUES (?1, ?2, 'paragraph', ?3)",
                params![format!("multi-block-{index}"), node_id, body],
            )
            .unwrap();
    }
    transaction.commit().unwrap();
    eprintln!(
        "inserted 20 x ~1 MiB blocks ({:.1} MiB each) in {:.0} ms",
        body.len() as f64 / 1_048_576.0,
        insert_started.elapsed().as_secs_f64() * 1000.0,
    );

    eprintln!("words | total ms | ms/note | ms/term/note | <=100ms/note");
    // (word count, average total ms, ms/note, ms/term/note)
    let mut rows: Vec<(usize, f64, f64, f64)> = Vec::new();
    for &word_count in &[1usize, 2, 4, 8] {
        let query = all_terms[..word_count].join(" ");

        // Warm up the page cache and posting lists for this query shape.
        let warm = search::search(&conn, &query, 50, None).unwrap();
        assert_eq!(
            warm.hits.len(),
            20,
            "query {query:?} should match all 20 notes"
        );

        let mut timings = Vec::new();
        for _ in 0..5 {
            let started = std::time::Instant::now();
            let page = search::search(&conn, &query, 50, None).unwrap();
            let elapsed = started.elapsed().as_secs_f64() * 1000.0;
            assert_eq!(page.hits.len(), 20);
            timings.push(elapsed);
            std::hint::black_box(&page);
        }
        let average = timings.iter().sum::<f64>() / timings.len() as f64;
        let per_note = average / 20.0;
        let per_term_note = per_note / word_count as f64;
        rows.push((word_count, average, per_note, per_term_note));
        eprintln!(
            "{word_count:>5} | {average:>8.1} | {per_note:>7.2} | {per_term_note:>12.3} | {}",
            if per_note <= 100.0 { "yes" } else { "NO" }
        );
    }

    let max_coeff = rows.iter().map(|row| row.3).fold(0.0_f64, f64::max);
    let min_coeff = rows
        .iter()
        .map(|row| row.3)
        .fold(f64::INFINITY, f64::min);
    eprintln!(
        "per-term coefficient {min_coeff:.2}–{max_coeff:.2} ms/term/note \
         (~linear ⇒ ≤100ms/note up to ~{:.1} terms on 1 MiB notes)",
        100.0 / max_coeff
    );

    if !cfg!(debug_assertions) {
        // The guarantee is *linear* growth with a bounded per-term coefficient:
        // adding a term must not compound. `make_snippet` still scans the full
        // block once per term to locate the first match, so the coefficient is
        // roughly one 1 MiB first-match scan. The absolute numbers vary a lot
        // between machines and runs, so the gate is on the *shape* (linear, with
        // a generous ceiling); the table above records the ≤100 ms/note verdict
        // for each word count instead of hard-gating a noisy wall-clock.
        assert!(
            max_coeff <= 40.0,
            "N61 gate: per-term cost {max_coeff:.2} ms/term/note exceeds 40 ms"
        );
        assert!(
            max_coeff / min_coeff <= 2.0,
            "per-term cost should be ~linear; spread {min_coeff:.2}–{max_coeff:.2} ms"
        );
    }
    if let Some(&(word_count, _, per_note, _)) = rows.iter().find(|row| row.2 > 100.0) {
        eprintln!(
            "NOTE: {word_count}-term query is {per_note:.1} ms/note — over the 100 ms/note \
             single-term budget. Cost is linear (see the coefficient above); this row records \
             the growth rather than asserting it away."
        );
    }
}

