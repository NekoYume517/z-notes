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

#[test]
fn migration_installs_four_fts_tables_and_syncs_them() {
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
        "blocks_fts_trigram",
        "nodes_fts",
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
    assert!(search::search(&conn, "zebra", 10, None).unwrap().hits.is_empty());
    assert_eq!(hit_ids(&search::search(&conn, "yak", 10, None).unwrap()), vec![id]);

    // Deleting the node cascades to its blocks; both mirrors must drop it.
    conn.execute("DELETE FROM nodes WHERE id = ?1", [id]).unwrap();
    assert!(search::search(&conn, "yak", 10, None).unwrap().hits.is_empty());
    assert!(search::search(&conn, "Trigger", 10, None).unwrap().hits.is_empty());
}

#[test]
fn migration_rebuilds_index_for_rows_that_pre_existed() {
    let dir = tempdir().unwrap();
    let path = dir.path().join(".znotes").join("index.db");
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();

    // Build a v1-only database by hand, insert rows, then migrate to v2.
    {
        let mut conn = Connection::open(&path).unwrap();
        conn.execute_batch(znotes_core::db::schema::SCHEMA_V1).unwrap();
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
        assert_eq!(znotes_core::db::current_version(&conn).unwrap(), LATEST_VERSION);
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
fn cjk_queries_find_substrings_only_through_trigram() {
    let (_dir, conn) = temp_db();
    let long = note_with_body(&conn, "中文搜索引擎笔记", "正文无关");
    let short = note_with_body(&conn, "搜索技巧", "正文无关");

    // Three or more Han characters: trigram matches a substring of the title.
    let page = search::search(&conn, "中文搜索", 10, None).unwrap();
    assert_eq!(page.mode, SearchMode::Substring);
    assert_eq!(hit_ids(&page), vec![long]);

    // Two Han characters: unicode61 tokenises the whole run, so a prefix of the
    // run matches while a mid-run substring does not (that is what trigram is
    // for, and trigram cannot answer a 2-character query).
    let page = search::search(&conn, "搜索", 10, None).unwrap();
    assert_eq!(page.mode, SearchMode::Prefix);
    assert_eq!(hit_ids(&page), vec![short]);
    assert!(!page.hits[0].snippet.is_empty());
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
    assert!(
        search::search(&conn, "anything", 10, Some(&(search::MAX_OFFSET + 1).to_string())).is_err()
    );

    // A cursor past the end is valid but yields nothing.
    let page = search::search(&conn, "anything", 10, Some("999")).unwrap();
    assert!(page.hits.is_empty());
    assert!(!page.has_more);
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

    for query in ["c++", "a.b", "\"quoted\"", "*", "AND", "NEAR(a b)", "a-b", "a:b"] {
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
/// N11_FIXTURE=<dir> cargo test --release -p znotes-core --test search_fts -- --ignored --nocapture
/// ```
///
/// Opening the fixture runs migration 2, which builds both FTS mirrors in one
/// `rebuild` pass; only then are the 100 queries timed. Queries rotate through
/// prefix, substring, CJK and multi-term shapes. In a release build the p95
/// gate is enforced; debug builds only print.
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
        .query_row("SELECT COUNT(*) FROM nodes WHERE type = 'note'", [], |row| {
            row.get(0)
        })
        .unwrap();
    let blocks: i64 = conn
        .query_row("SELECT COUNT(*) FROM blocks", [], |row| row.get(0))
        .unwrap();
    eprintln!("fixture: {notes} notes, {blocks} blocks; open+migrate {open_ms:.1} ms");

    let queries = [
        "se", "al", "index", "search", "gamma", "lambda", "vault", "editor",
        "知识", "搜索", "中文搜索", "数据库", "索引", "note 42", "alpha beta",
        "note 9000", "markdown", "cache", "graph", "全文",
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
