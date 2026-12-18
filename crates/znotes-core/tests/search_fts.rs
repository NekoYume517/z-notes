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
use znotes_core::search::{self, route_query, MatchKind, SearchFields, SearchMode, SearchOptions, SearchSort};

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

/* -------------------------------------------------------------------------- */
/* Multi-target hits and source-free snippets                                  */
/* -------------------------------------------------------------------------- */

/// Insert a block with an explicit type and sort order (the table's FTS
/// triggers fire for every insert).
fn insert_typed_block(
    conn: &Connection,
    uid: &str,
    node_id: i64,
    block_type: &str,
    sort: i64,
    content: &str,
) -> i64 {
    conn.execute(
        "INSERT INTO blocks (uid, node_id, type, sort, content) VALUES (?1, ?2, ?3, ?4, ?5)",
        params![uid, node_id, block_type, sort, content],
    )
    .unwrap();
    conn.last_insert_rowid()
}

#[test]
fn a_note_with_several_matching_blocks_returns_one_hit_with_several_targets_in_document_order() {
    let (_dir, conn) = temp_db();
    let id = note_with_body(&conn, "Multi target", "first needle block");

    // Insertion order is sort 3, 1, 2, -1; document order must be -1, 0, 1, 2, 3.
    insert_typed_block(&conn, "multi-b3", id, "paragraph", 3, "fourth needle block");
    insert_typed_block(&conn, "multi-b1", id, "paragraph", 1, "second needle block");
    insert_typed_block(&conn, "multi-b2", id, "paragraph", 2, "third needle block");
    insert_typed_block(&conn, "multi-b0", id, "paragraph", -1, "zeroth needle block");

    let page = search::search(&conn, "needle", 10, None).unwrap();
    assert_eq!(hit_ids(&page), vec![id], "one hit per note");
    let hit = &page.hits[0];
    assert_eq!(hit.matched, MatchKind::Body);
    assert_eq!(hit.targets.len(), 5, "every matching block is a target");
    // `snippet` stays the first target for single-line callers.
    assert_eq!(hit.snippet, hit.targets[0].snippet);
    let snippets: Vec<&str> = hit.targets.iter().map(|t| t.snippet.as_str()).collect();
    assert_eq!(
        snippets,
        vec![
            "zeroth [needle] block",
            "first [needle] block",
            "second [needle] block",
            "third [needle] block",
            "fourth [needle] block",
        ]
    );
}

#[test]
fn body_targets_are_capped_at_max_targets() {
    let (_dir, conn) = temp_db();
    let id = note_with_body(&conn, "Capped", "needle zero");
    for index in 1..(search::MAX_TARGETS + 3) {
        insert_typed_block(
            &conn,
            &format!("cap-{index}"),
            id,
            "paragraph",
            index as i64,
            &format!("needle {index}"),
        );
    }
    let page = search::search(&conn, "needle", 10, None).unwrap();
    assert_eq!(page.hits.len(), 1);
    assert_eq!(page.hits[0].targets.len(), search::MAX_TARGETS);
    assert_eq!(page.hits[0].targets[0].snippet, "[needle] zero");
}

#[test]
fn title_and_tag_hits_carry_a_single_target() {
    let (_dir, conn) = temp_db();
    let title_hit = note_with_body(&conn, "Needle handbook", "no match here");
    let tagged = note_with_body(&conn, "Unrelated", "no match here");
    assign_tags(&conn, tagged, &["work/needle"]);

    let page = search::search(&conn, "needle", 10, None).unwrap();
    assert_eq!(hit_ids(&page), vec![title_hit, tagged]);
    for hit in &page.hits {
        assert_eq!(hit.targets.len(), 1, "{:?} should have one target", hit.matched);
        assert_eq!(hit.snippet, hit.targets[0].snippet);
    }
    assert_eq!(page.hits[0].targets[0].snippet, "[Needle] handbook");
    assert_eq!(page.hits[1].targets[0].snippet, "#work/needle");
}

#[test]
fn multi_term_hits_return_one_target_per_matching_block() {
    let (_dir, conn) = temp_db();
    let id = note_with_body(&conn, "Cross blocks", "alpha lives in block one");
    insert_typed_block(&conn, "cross-b1", id, "paragraph", 1, "beta lives in block two");
    insert_typed_block(&conn, "cross-b2", id, "paragraph", 2, "unrelated third block");

    let page = search::search(&conn, "alpha beta", 10, None).unwrap();
    assert_eq!(hit_ids(&page), vec![id]);
    let hit = &page.hits[0];
    assert_eq!(hit.matched, MatchKind::Body);
    assert_eq!(hit.targets.len(), 2, "both matching blocks are targets");
    assert!(hit.targets[0].snippet.contains("[alpha]"), "{:?}", hit.targets[0].snippet);
    assert!(hit.targets[1].snippet.contains("[beta]"), "{:?}", hit.targets[1].snippet);
    assert!(!hit.targets[1].snippet.contains("unrelated"));
}

#[test]
fn fenced_code_is_stripped_from_snippets_and_code_only_matches_are_dropped() {
    let (_dir, conn) = temp_db();
    let body = "前文段落\n\n```js\nfunction hello(name) {\n  return \"你好，\" + name;\n}\n```\n\n后文段落";
    let id = note_with_body(&conn, "教程笔记", body);

    // A query that only appears inside the fenced code block must not surface
    // the note with a raw source snippet.
    let code_only = search::search(&conn, "function", 10, None).unwrap();
    assert!(
        hit_ids(&code_only).is_empty(),
        "code-only match must not appear: {:?}",
        code_only.hits
    );
    let chinese_code_only = search::search(&conn, "你好", 10, None).unwrap();
    assert!(
        hit_ids(&chinese_code_only).is_empty(),
        "CJK code-only match must not appear: {:?}",
        chinese_code_only.hits
    );

    // A query in the prose still matches, and the snippet never exposes the
    // fence or the code lines.
    let page = search::search(&conn, "前文", 10, None).unwrap();
    assert_eq!(hit_ids(&page), vec![id]);
    let snippet = &page.hits[0].targets[0].snippet;
    assert!(snippet.contains("[前文]"), "snippet was {snippet:?}");
    assert!(snippet.contains("后文段落"), "snippet was {snippet:?}");
    assert!(!snippet.contains("```"), "fence leaked: {snippet:?}");
    assert!(!snippet.contains("function"), "code leaked: {snippet:?}");
    assert!(!snippet.contains("return"), "code leaked: {snippet:?}");
}

#[test]
fn code_block_rows_are_not_targets() {
    let (_dir, conn) = temp_db();
    let id = note_with_body(&conn, "Code block note", "prose needle line");
    insert_typed_block(&conn, "code-1", id, "code", 1, "needle inside code block");
    insert_typed_block(&conn, "codeb-1", id, "code_block", 2, "needle inside code_block");

    let page = search::search(&conn, "needle", 10, None).unwrap();
    assert_eq!(hit_ids(&page), vec![id]);
    assert_eq!(
        page.hits[0].targets.len(),
        1,
        "only the prose block is a target: {:?}",
        page.hits[0].targets
    );
    assert_eq!(page.hits[0].targets[0].snippet, "prose [needle] line");

    // A note whose only matching text sits in a `code` block is dropped.
    let only_code = note_with_body(&conn, "Only code", "plain text");
    insert_typed_block(&conn, "code-only", only_code, "code", 0, "secret_keyword");
    let page = search::search(&conn, "secret_keyword", 10, None).unwrap();
    assert!(page.hits.is_empty(), "code block match must not appear: {:?}", page.hits);
}

#[test]
fn markdown_noise_is_reduced_in_snippets() {
    let (_dir, conn) = temp_db();
    let body = "# 标题\n\n**粗体** 和 [链接文字](https://example.com) 与 `行内代码`";
    let id = note_with_body(&conn, "Markdown note", body);

    let page = search::search(&conn, "链接文字", 10, None).unwrap();
    assert_eq!(hit_ids(&page), vec![id]);
    let snippet = &page.hits[0].targets[0].snippet;
    assert!(snippet.contains("[链接文字]"), "snippet was {snippet:?}");
    assert!(!snippet.contains("**"), "markers leaked: {snippet:?}");
    assert!(!snippet.contains("]("), "link syntax leaked: {snippet:?}");
    assert!(!snippet.contains("# 标题"), "heading marker leaked: {snippet:?}");
}

/// The editor autosaves a note as ONE paragraph block holding the whole
/// Markdown body (see `recovery::save_note_body`). A body hit must therefore
/// split that single block into one target per match span, not one per block.
#[test]
fn real_storage_single_paragraph_block_splits_into_targets_per_matching_paragraph() {
    let (_dir, conn) = temp_db();
    let body = concat!(
        "第一段介绍蓝鲸目标，这种大型海洋生物生活在深海之中，游动缓慢却极为优雅。它们的叫声可以传出很远，科学家至今仍在研究。\n\n",
        "中间是一段普通的说明文字，没有任何需要检索的内容，只是作为段落之间的间隔。\n\n",
        "第二段再次提到蓝鲸目标，用来确认同一块里的多个匹配可以分别成为搜索结果目标。这里还有一些补充的说明文字，使这一段足够长。\n\n",
        "```js\nfunction findWhale() {\n  return \"蓝鲸目标\";\n}\n```\n\n",
        "第三段也写到了蓝鲸目标，作为整篇笔记的结尾，用来验证搜索结果的顺序与段落顺序一致。"
    );
    let id = note_with_body(&conn, "真实存储笔记", body);
    // Exactly one stored block, like an editor autosave.
    let block_count: i64 = conn
        .query_row("SELECT COUNT(*) FROM blocks WHERE node_id = ?1", [id], |row| row.get(0))
        .unwrap();
    assert_eq!(block_count, 1);

    let page = search::search(&conn, "蓝鲸目标", 10, None).unwrap();
    assert_eq!(hit_ids(&page), vec![id], "one hit for the note");
    let hit = &page.hits[0];
    assert_eq!(hit.matched, MatchKind::Body);
    assert_eq!(hit.targets.len(), 3, "three prose targets, fence excluded: {:?}", hit.targets);
    assert_eq!(hit.snippet, hit.targets[0].snippet);
    let snippets: Vec<&str> = hit.targets.iter().map(|t| t.snippet.as_str()).collect();
    // Document order: first paragraph, second paragraph, third paragraph.
    assert!(snippets[0].contains("第一段介绍[蓝鲸目标]"), "{:?}", snippets[0]);
    assert!(snippets[1].contains("第二段再次提到[蓝鲸目标]"), "{:?}", snippets[1]);
    assert!(snippets[2].contains("第三段也写到了[蓝鲸目标]"), "{:?}", snippets[2]);
    for snippet in &snippets {
        assert!(snippet.contains("[蓝鲸目标]"), "target was {snippet:?}");
        assert!(!snippet.contains("```"), "fence leaked: {snippet:?}");
        assert!(!snippet.contains("function"), "code leaked: {snippet:?}");
    }
}

#[test]
fn a_long_line_with_two_distant_matches_yields_two_different_windows() {
    let (_dir, conn) = temp_db();
    // Same term twice on one line, separated by > SNIPPET_WIDTH characters.
    let filler = "填充内容".repeat(50); // 200 chars
    let body = format!("蓝鲸目标出现在开头，随后是{}，最后再次出现蓝鲸目标收尾。", filler);
    let id = note_with_body(&conn, "长行笔记", &body);

    let page = search::search(&conn, "蓝鲸目标", 10, None).unwrap();
    assert_eq!(hit_ids(&page), vec![id]);
    let targets = &page.hits[0].targets;
    assert_eq!(targets.len(), 2, "distant matches are two windows: {:?}", targets);
    assert_ne!(targets[0].snippet, targets[1].snippet);
    assert!(targets[0].snippet.contains("[蓝鲸目标]") && targets[0].snippet.starts_with("[蓝鲸目标]"));
    assert!(targets[1].snippet.contains("[蓝鲸目标]") && targets[1].snippet.ends_with("[蓝鲸目标]收尾。"));
    // Windows are clipped on opposite sides, so both carry a leading/trailing ellipsis.
    assert!(targets[0].snippet.ends_with('…'), "{:?}", targets[0].snippet);
    assert!(targets[1].snippet.starts_with('…'), "{:?}", targets[1].snippet);
}

#[test]
fn a_short_line_repeating_the_term_five_times_collapses_to_one_target() {
    let (_dir, conn) = temp_db();
    let id = note_with_body(&conn, "短行笔记", "你好你好你好你好你好");

    // 「你好」 is two CJK characters, so it routes to the bigram index.
    let page = search::search(&conn, "你好", 10, None).unwrap();
    assert_eq!(page.mode, SearchMode::Bigram);
    assert_eq!(hit_ids(&page), vec![id]);
    let targets = &page.hits[0].targets;
    assert_eq!(targets.len(), 1, "identical windows collapse: {:?}", targets);
    assert!(targets[0].snippet.contains("你好"), "target was {:?}", targets[0].snippet);
    assert!(!targets[0].snippet.contains("…"), "the whole line fits: {:?}", targets[0].snippet);
}

#[test]
fn a_single_match_in_one_block_keeps_the_original_exact_snippet() {
    let (_dir, conn) = temp_db();
    let id = note_with_body(
        &conn,
        "Snippet note",
        "leading words then the extraordinary marker and trailing words",
    );

    let page = search::search(&conn, "extraordinary", 10, None).unwrap();
    assert_eq!(hit_ids(&page), vec![id]);
    assert_eq!(page.hits[0].targets.len(), 1);
    assert_eq!(
        page.hits[0].targets[0].snippet,
        "leading words then the [extraordinary] marker and trailing words"
    );
    assert_eq!(page.hits[0].snippet, page.hits[0].targets[0].snippet);
    assert_eq!(page.hits[0].targets[0].anchor, 0);
}

/* -------------------------------------------------------------------------- */
/* Target anchors (`SearchTarget.anchor`)                                      */
/* -------------------------------------------------------------------------- */

/// Count the `[...]` highlight spans rendered into a snippet.
fn highlight_count(snippet: &str) -> usize {
    snippet.matches('[').count()
}

#[test]
fn targets_report_the_highlight_index_of_their_own_match() {
    let (_dir, conn) = temp_db();
    // One paragraph block holding five paragraphs; matches 1-3 sit within 160
    // chars of each other, while the fourth match is far past the first window.
    // So the first window holds three highlights: the targets on paragraphs
    // 1, 2 and 3 share that same snippet but must anchor at highlight 0, 1
    // and 2 respectively.
    let body = format!(
        "第一段提到蓝鲸目标。\n\n第二段也写蓝鲸目标。\n\n第三段还有蓝鲸目标。\n\n{}\n\n第四段最后蓝鲸目标。",
        "填充内容".repeat(60)
    );
    let id = note_with_body(&conn, "Anchor note", &body);

    let page = search::search(&conn, "蓝鲸目标", 10, None).unwrap();
    assert_eq!(hit_ids(&page), vec![id]);
    let targets = &page.hits[0].targets;
    // Paragraphs 1-3 share one window (3 targets), paragraph 4 has its own.
    assert_eq!(targets.len(), 4, "targets were {targets:?}");
    assert_eq!(targets[0].anchor, 0);
    assert_eq!(targets[1].anchor, 1, "snippet was {:?}", targets[1].snippet);
    assert_eq!(targets[2].anchor, 2, "snippet was {:?}", targets[2].snippet);
    assert_eq!(targets[0].snippet, targets[1].snippet);
    assert_eq!(targets[1].snippet, targets[2].snippet);
    assert_eq!(highlight_count(&targets[0].snippet), 3, "snippet was {:?}", targets[0].snippet);
    // The last target sits in its own window and anchors at highlight 0.
    let last = targets.last().unwrap();
    assert_eq!(last.anchor, 0, "last target was {last:?}");
    assert_ne!(last.snippet, targets[0].snippet);
    assert!(last.snippet.contains("[蓝鲸目标]"), "last snippet was {:?}", last.snippet);
    // Every anchor points at a real highlight that matches the term.
    for target in targets {
        let spans = parse_highlight_spans(&target.snippet);
        assert!(
            target.anchor < spans.len(),
            "anchor {} out of range for {target:?}",
            target.anchor
        );
        assert_eq!(spans[target.anchor], "蓝鲸目标", "target {target:?}");
    }
}

/// The text of each unescaped `[...]` highlight span in a snippet, in order.
fn parse_highlight_spans(snippet: &str) -> Vec<String> {
    let mut spans = Vec::new();
    let mut current: Option<String> = None;
    let mut chars = snippet.chars().peekable();
    while let Some(c) = chars.next() {
        match (c, chars.peek()) {
            ('\\', Some('[')) | ('\\', Some(']')) => {
                let escaped = chars.next().unwrap();
                if let Some(buf) = current.as_mut() {
                    buf.push(escaped);
                }
            }
            ('[', _) if current.is_none() => current = Some(String::new()),
            (']', _) if current.is_some() => spans.push(current.take().unwrap()),
            _ => {
                if let Some(buf) = current.as_mut() {
                    buf.push(c);
                }
            }
        }
    }
    spans
}

#[test]
fn title_tag_and_attachment_hits_anchor_at_zero() {
    let (_dir, conn) = temp_db();
    let title_hit = note_with_body(&conn, "Needle handbook", "no match here");
    let tagged = note_with_body(&conn, "Unrelated", "no match here");
    assign_tags(&conn, tagged, &["work/needle"]);

    let page = search::search(&conn, "needle", 10, None).unwrap();
    assert_eq!(hit_ids(&page), vec![title_hit, tagged]);
    for hit in &page.hits {
        assert_eq!(hit.targets.len(), 1);
        assert_eq!(hit.targets[0].anchor, 0, "hit {:?}", hit.matched);
    }
}

#[test]
fn multi_term_targets_anchor_at_their_own_term() {
    let (_dir, conn) = temp_db();
    // One block, one line carrying both terms: a single window highlights both,
    // but only the first span anchors the one target (anchor 0).
    let id = note_with_body(&conn, "Both terms", "alpha and beta share this line");
    let page = search::search(&conn, "alpha beta", 10, None).unwrap();
    assert_eq!(hit_ids(&page), vec![id]);
    assert_eq!(page.hits[0].targets.len(), 1);
    assert_eq!(page.hits[0].targets[0].anchor, 0);
    let spans = parse_highlight_spans(&page.hits[0].targets[0].snippet);
    assert_eq!(spans, vec!["alpha".to_string(), "beta".to_string()]);

    // Two terms in two separate paragraphs: both lines fit one 160-char
    // window, so the two targets share the same snippet, each anchored at its
    // own highlight (0 for gamma, 1 for delta).
    let id = note_with_body(
        &conn,
        "Split terms",
        "gamma is in the first paragraph\ndelta is in the second paragraph",
    );
    let page = search::search(&conn, "gamma delta", 10, None).unwrap();
    assert_eq!(hit_ids(&page), vec![id]);
    let targets = &page.hits[0].targets;
    assert_eq!(targets.len(), 2, "targets were {targets:?}");
    assert_eq!(targets[0].snippet, targets[1].snippet);
    assert_eq!(targets[0].anchor, 0);
    assert_eq!(targets[1].anchor, 1, "snippet was {:?}", targets[1].snippet);
    assert_eq!(
        parse_highlight_spans(&targets[0].snippet),
        vec!["gamma".to_string(), "delta".to_string()]
    );

    // Two terms far apart (separate windows): each target anchors at 0.
    let filler = "填充内容".repeat(60);
    let id = note_with_body(
        &conn,
        "Far split terms",
        &format!("epsilon 开头 {filler} zeta 结尾"),
    );
    let page = search::search(&conn, "epsilon zeta", 10, None).unwrap();
    assert_eq!(hit_ids(&page), vec![id]);
    let targets = &page.hits[0].targets;
    assert_eq!(targets.len(), 2, "targets were {targets:?}");
    assert_ne!(targets[0].snippet, targets[1].snippet);
    assert_eq!(targets[0].anchor, 0);
    assert_eq!(targets[1].anchor, 0);
    assert_eq!(parse_highlight_spans(&targets[0].snippet), vec!["epsilon".to_string()]);
    assert_eq!(parse_highlight_spans(&targets[1].snippet), vec!["zeta".to_string()]);
}

/* -------------------------------------------------------------------------- */
/* Search options: matched fields and sort order                               */
/* -------------------------------------------------------------------------- */

fn options(sort: SearchSort, fields: SearchFields) -> SearchOptions {
    SearchOptions { sort, fields }
}

fn fields_from(list: &[&str]) -> SearchFields {
    let owned: Vec<String> = list.iter().map(|item| item.to_string()).collect();
    SearchFields::from_option(Some(&owned)).unwrap()
}

#[test]
fn field_selection_limits_which_tiers_produce_hits() {
    let (_dir, conn) = temp_db();
    // A: title match; B: body match; C: tag match; D: the term only lives in a
    // fenced code block inside its body (stripped -> no hit).
    let a = note_with_body(&conn, "Uniquetoken handbook", "plain text");
    let b = note_with_body(&conn, "Plain B", "body mentions uniquetoken here");
    let c = note_with_body(&conn, "Plain C", "nothing here");
    assign_tags(&conn, c, &["topic/uniquetoken"]);
    let _d = note_with_body(
        &conn,
        "Plain D",
        "prose\n\n```\nuniquetoken in code fence\n```\n\nmore prose",
    );

    // Default (all fields): title tier A, then tag tier C, then body tier B.
    // The code-fence-only note is dropped because its cleaned text has no
    // match (regression guard: all-fields default must still exclude it).
    let all = search::search(&conn, "uniquetoken", 10, None).unwrap();
    assert_eq!(hit_ids(&all), vec![a, c, b]);

    // title only -> A.
    let title_only = search::search_with_options(
        &conn,
        "uniquetoken",
        10,
        None,
        &options(SearchSort::Relevance, fields_from(&["title"])),
    )
    .unwrap();
    assert_eq!(hit_ids(&title_only), vec![a]);
    assert_eq!(title_only.hits[0].matched, MatchKind::Title);

    // body only -> B (D has no prose match, so it is absent).
    let body_only = search::search_with_options(
        &conn,
        "uniquetoken",
        10,
        None,
        &options(SearchSort::Relevance, fields_from(&["body"])),
    )
    .unwrap();
    assert_eq!(hit_ids(&body_only), vec![b]);
    assert_eq!(body_only.hits[0].matched, MatchKind::Body);

    // tag only -> C.
    let tag_only = search::search_with_options(
        &conn,
        "uniquetoken",
        10,
        None,
        &options(SearchSort::Relevance, fields_from(&["tag"])),
    )
    .unwrap();
    assert_eq!(hit_ids(&tag_only), vec![c]);
    assert_eq!(tag_only.hits[0].matched, MatchKind::Tag);

    // title + body -> A (title tier) and B (body tier).
    let title_body = search::search_with_options(
        &conn,
        "uniquetoken",
        10,
        None,
        &options(SearchSort::Relevance, fields_from(&["title", "body"])),
    )
    .unwrap();
    assert_eq!(hit_ids(&title_body), vec![a, b]);
}

#[test]
fn a_note_matching_title_and_body_is_returned_by_body_only_with_body_tier() {
    let (_dir, conn) = temp_db();
    let id = note_with_body(&conn, "Needle both", "body also has needle");

    let page = search::search_with_options(
        &conn,
        "needle",
        10,
        None,
        &options(SearchSort::Relevance, fields_from(&["body"])),
    )
    .unwrap();
    assert_eq!(hit_ids(&page), vec![id], "one hit, not two");
    assert_eq!(page.hits[0].matched, MatchKind::Body);
    assert_eq!(page.hits[0].targets.len(), 1);
    assert!(page.hits[0].targets[0].snippet.contains("[needle]"));
}

#[test]
fn disabled_fields_cannot_satisfy_multi_term_queries() {
    let (_dir, conn) = temp_db();
    // term1 only in the title, term2 only in the body.
    let id = note_with_body(&conn, "Alpha title", "beta lives in the body");

    // title only: term2 has no allowed match -> note absent.
    let title_only = search::search_with_options(
        &conn,
        "alpha beta",
        10,
        None,
        &options(SearchSort::Relevance, fields_from(&["title"])),
    )
    .unwrap();
    assert!(title_only.hits.is_empty(), "got {:?}", title_only.hits);

    // title + body: both terms found -> present at the title tier.
    let both = search::search_with_options(
        &conn,
        "alpha beta",
        10,
        None,
        &options(SearchSort::Relevance, fields_from(&["title", "body"])),
    )
    .unwrap();
    assert_eq!(hit_ids(&both), vec![id]);
    assert_eq!(both.hits[0].matched, MatchKind::Title);

    // body only: term1 is not in the body at all (it is in the title) -> absent.
    let body_only = search::search_with_options(
        &conn,
        "alpha beta",
        10,
        None,
        &options(SearchSort::Relevance, fields_from(&["body"])),
    )
    .unwrap();
    assert!(body_only.hits.is_empty(), "got {:?}", body_only.hits);
}

#[test]
fn filter_only_queries_ignore_field_selection() {
    let (_dir, conn) = temp_db();
    let tagged = note_with_body(&conn, "A note", "nothing special");
    let _other = note_with_body(&conn, "B note", "nothing special");
    assign_tags(&conn, tagged, &["工作"]);

    let page = search::search_with_options(
        &conn,
        "tag:工作",
        20,
        None,
        &options(SearchSort::Relevance, fields_from(&["body"])),
    )
    .unwrap();
    assert_eq!(hit_ids(&page), vec![tagged]);
    assert_eq!(page.hits[0].matched, MatchKind::Tag);
}

#[test]
fn unknown_sort_and_field_names_are_rejected() {
    assert!(SearchSort::parse("relevance").is_ok());
    assert!(SearchSort::parse("updated").is_ok());
    assert!(SearchSort::parse("created").is_ok());
    assert!(SearchSort::parse("newest").is_err());
    assert!(SearchFields::from_option(Some(&["title".to_string()])).is_ok());
    assert!(SearchFields::from_option(Some(&["body".to_string(), "summary".to_string()])).is_err());
    assert!(SearchOptions::parse(Some("bogus"), None).is_err());
    assert!(SearchOptions::parse(None, Some(&["nope".to_string()])).is_err());
    // Blank / None defaults.
    assert_eq!(SearchOptions::parse(None, None).unwrap(), SearchOptions::default());
    assert_eq!(SearchOptions::parse(Some(""), Some(&[])).unwrap(), SearchOptions::default());
}

#[test]
fn time_sorts_order_the_whole_result_set_and_page_with_the_cursor() {
    let (_dir, conn) = temp_db();
    // Three matching notes; title tier outranks body tier on relevance, while
    // the timestamps order them differently for `updated` and `created`.
    let older_updated_newer_created = note_with_body(&conn, "needle first body", "needle here");
    let newest_updated = note_with_body(&conn, "plain", "needle body middle");
    let title_hit = note_with_body(&conn, "needle title", "plain body");
    conn.execute(
        "UPDATE nodes SET updated_at = '2024-01-01T00:00:00.000Z', created_at = '2026-03-01T00:00:00.000Z' WHERE id = ?1",
        [older_updated_newer_created],
    )
    .unwrap();
    conn.execute(
        "UPDATE nodes SET updated_at = '2026-02-01T00:00:00.000Z', created_at = '2024-01-01T00:00:00.000Z' WHERE id = ?1",
        [newest_updated],
    )
    .unwrap();
    conn.execute(
        "UPDATE nodes SET updated_at = '2025-06-01T00:00:00.000Z', created_at = '2025-06-01T00:00:00.000Z' WHERE id = ?1",
        [title_hit],
    )
    .unwrap();

    // Relevance: tier order — title hit first, then body hits (BM25 order).
    let relevance = search::search_with_options(
        &conn,
        "needle",
        10,
        None,
        &options(SearchSort::Relevance, SearchFields::all()),
    )
    .unwrap();
    assert_eq!(relevance.hits.len(), 3);
    assert_eq!(relevance.hits[0].node_id, title_hit);
    assert_eq!(relevance.hits[0].matched, MatchKind::Title);

    // Updated: newest updated_at first.
    let updated = search::search_with_options(
        &conn,
        "needle",
        10,
        None,
        &options(SearchSort::Updated, SearchFields::all()),
    )
    .unwrap();
    assert_eq!(
        hit_ids(&updated),
        vec![newest_updated, title_hit, older_updated_newer_created]
    );

    // Created: newest created_at first.
    let created = search::search_with_options(
        &conn,
        "needle",
        10,
        None,
        &options(SearchSort::Created, SearchFields::all()),
    )
    .unwrap();
    assert_eq!(
        hit_ids(&created),
        vec![older_updated_newer_created, title_hit, newest_updated]
    );

    // Paging under `updated` with limit 2: page 1 = newest two, page 2 = rest,
    // no duplicates and nothing dropped.
    let page1 = search::search_with_options(
        &conn,
        "needle",
        2,
        None,
        &options(SearchSort::Updated, SearchFields::all()),
    )
    .unwrap();
    assert_eq!(hit_ids(&page1), vec![newest_updated, title_hit]);
    assert!(page1.has_more);
    let cursor = page1.next_cursor.clone().expect("next cursor");
    assert_eq!(cursor, "2");
    let page2 = search::search_with_options(
        &conn,
        "needle",
        2,
        Some(&cursor),
        &options(SearchSort::Updated, SearchFields::all()),
    )
    .unwrap();
    assert_eq!(hit_ids(&page2), vec![older_updated_newer_created]);
    assert!(!page2.has_more);
    assert_eq!(page2.next_cursor, None);

    // Same paging check for `created`.
    let page1 = search::search_with_options(
        &conn,
        "needle",
        2,
        None,
        &options(SearchSort::Created, SearchFields::all()),
    )
    .unwrap();
    assert_eq!(hit_ids(&page1), vec![older_updated_newer_created, title_hit]);
    let cursor = page1.next_cursor.clone().expect("next cursor");
    let page2 = search::search_with_options(
        &conn,
        "needle",
        2,
        Some(&cursor),
        &options(SearchSort::Created, SearchFields::all()),
    )
    .unwrap();
    assert_eq!(hit_ids(&page2), vec![newest_updated]);
    assert!(!page2.has_more);
}

#[test]
fn time_sort_tie_breaks_by_larger_note_id_first() {
    let (_dir, conn) = temp_db();
    let first = note_with_body(&conn, "Note A", "needle in body");
    let second = note_with_body(&conn, "Note B", "needle in body");
    let third = note_with_body(&conn, "Note C", "needle in body");
    for id in [first, second, third] {
        conn.execute(
            "UPDATE nodes SET updated_at = '2025-01-01T00:00:00.000Z' WHERE id = ?1",
            [id],
        )
        .unwrap();
    }
    let page = search::search_with_options(
        &conn,
        "needle",
        10,
        None,
        &options(SearchSort::Updated, SearchFields::all()),
    )
    .unwrap();
    assert_eq!(hit_ids(&page), vec![third, second, first]);
}

#[test]
fn time_sort_with_field_filter_only_orders_the_allowed_hits() {
    let (_dir, conn) = temp_db();
    let title_only = note_with_body(&conn, "needle in title", "plain");
    let tag_only = note_with_body(&conn, "plain", "plain");
    assign_tags(&conn, tag_only, &["needle"]);
    conn.execute(
        "UPDATE nodes SET updated_at = '2026-05-01T00:00:00.000Z' WHERE id = ?1",
        [title_only],
    )
    .unwrap();
    conn.execute(
        "UPDATE nodes SET updated_at = '2026-06-01T00:00:00.000Z' WHERE id = ?1",
        [tag_only],
    )
    .unwrap();

    // Both allowed: newest first -> tag hit, then title hit.
    let both = search::search_with_options(
        &conn,
        "needle",
        10,
        None,
        &options(SearchSort::Updated, fields_from(&["title", "tag"])),
    )
    .unwrap();
    assert_eq!(hit_ids(&both), vec![tag_only, title_only]);

    // Tag disabled: only the title hit remains, still ordered.
    let title_only_fields = search::search_with_options(
        &conn,
        "needle",
        10,
        None,
        &options(SearchSort::Updated, fields_from(&["title"])),
    )
    .unwrap();
    assert_eq!(hit_ids(&title_only_fields), vec![title_only]);
}

