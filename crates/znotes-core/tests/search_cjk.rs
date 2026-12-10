//! Integration tests for two-character CJK search through the bigram index
//! (N57).
//!
//! The case these cover is the one `unicode61` and `trigram` both miss: a
//! common two-character Chinese word in the *middle* of a run of Han
//! characters (`中文搜索内容`), where `unicode61` sees one long token and
//! `trigram` needs three characters. Every test runs against a freshly
//! migrated, file-backed database, so the migration-3 triggers, the backfill,
//! and the router all exercise the real schema.

use rusqlite::{params, Connection};
use tempfile::tempdir;
use znotes_core::db::{current_version, migrate, open_db, LATEST_VERSION};
use znotes_core::note;
use znotes_core::search::{self, MatchKind, SearchMode};

fn temp_db() -> (tempfile::TempDir, Connection) {
    let dir = tempdir().unwrap();
    let conn = open_db(dir.path().join(".znotes").join("index.db")).unwrap();
    (dir, conn)
}

/// Create a note with a title and one body block.
fn note_with_body(conn: &Connection, title: &str, body: &str) -> i64 {
    note::create_note(conn, None, title, Some(body))
        .unwrap()
        .node
        .id
}

fn hit_ids(page: &search::SearchPage) -> Vec<i64> {
    page.hits.iter().map(|hit| hit.node_id).collect()
}

/// Run `query` and return `(mode, ids)`.
fn search_ids(conn: &Connection, query: &str) -> (SearchMode, Vec<i64>) {
    let page = search::search(conn, query, 20, None).unwrap();
    (page.mode, hit_ids(&page))
}

#[test]
fn two_character_query_matches_at_the_start_of_a_run() {
    let (_dir, conn) = temp_db();
    let id = note_with_body(&conn, "搜索技巧", "与查询无关的正文");

    let page = search::search(&conn, "搜索", 10, None).unwrap();
    assert_eq!(page.mode, SearchMode::Bigram);
    assert_eq!(hit_ids(&page), vec![id]);
    assert_eq!(page.hits[0].matched, MatchKind::Title);
    assert!(
        page.hits[0].snippet.contains("[搜索]"),
        "snippet was {:?}",
        page.hits[0].snippet
    );
}

#[test]
fn two_character_query_matches_inside_a_long_run() {
    let (_dir, conn) = temp_db();
    let middle = note_with_body(&conn, "与查询无关的标题", "这是中文搜索内容");
    let control = note_with_body(&conn, "另一个标题", "这是中文检索内容");

    // `搜索` sits in the middle of the five-Han-character run: unicode61 sees
    // one token `这是中文搜索内容` and can only match its prefix.
    let page = search::search(&conn, "搜索", 10, None).unwrap();
    assert_eq!(page.mode, SearchMode::Bigram);
    assert_eq!(hit_ids(&page), vec![middle]);
    assert_eq!(page.hits[0].matched, MatchKind::Body);
    assert!(
        page.hits[0].snippet.contains("[搜索]"),
        "snippet was {:?}",
        page.hits[0].snippet
    );
    assert!(!hit_ids(&page).contains(&control));
}

#[test]
fn two_character_query_matches_at_the_end_of_a_run() {
    let (_dir, conn) = temp_db();
    let id = note_with_body(&conn, "高效搜索", "无关正文");

    let (mode, ids) = search_ids(&conn, "搜索");
    assert_eq!(mode, SearchMode::Bigram);
    assert_eq!(ids, vec![id]);
}

#[test]
fn bigrams_cross_word_boundaries_but_never_whitespace() {
    let (_dir, conn) = temp_db();
    // `文搜` is not a word; it is the pair straddling 中文 | 搜索.
    let joined = note_with_body(&conn, "连写", "中文搜索");
    let spaced = note_with_body(&conn, "分写", "中文 搜索");

    let page = search::search(&conn, "文搜", 10, None).unwrap();
    assert_eq!(page.mode, SearchMode::Bigram);
    assert_eq!(hit_ids(&page), vec![joined]);
    assert!(!hit_ids(&page).contains(&spaced));

    // No pair means no match: 中 is not adjacent to 索.
    assert!(search::search(&conn, "中索", 10, None)
        .unwrap()
        .hits
        .is_empty());
}

#[test]
fn mixed_chinese_and_english_text_is_searchable_either_way() {
    let (_dir, conn) = temp_db();
    let id = note_with_body(&conn, "混合文本 mixed", "使用 Rust语言 编写工具");

    let page = search::search(&conn, "使用", 10, None).unwrap();
    assert_eq!(page.mode, SearchMode::Bigram);
    assert_eq!(hit_ids(&page), vec![id]);
    assert_eq!(page.hits[0].matched, MatchKind::Body);

    // A pair that spans scripts is indexed too.
    let page = search::search(&conn, "t语", 10, None).unwrap();
    assert_eq!(page.mode, SearchMode::Bigram);
    assert_eq!(hit_ids(&page), vec![id]);

    // Plain English keeps using the trigram substring index.
    let page = search::search(&conn, "Rust", 10, None).unwrap();
    assert_eq!(page.mode, SearchMode::Substring);
    assert_eq!(hit_ids(&page), vec![id]);
}

#[test]
fn title_hits_rank_before_body_hits_for_a_bigram_query() {
    let (_dir, conn) = temp_db();
    let title = note_with_body(&conn, "搜索手册", "无关正文");
    let body = note_with_body(&conn, "无关标题", "正文里的中文搜索例子");

    let page = search::search(&conn, "搜索", 10, None).unwrap();
    assert_eq!(hit_ids(&page), vec![title, body]);
    assert_eq!(page.hits[0].matched, MatchKind::Title);
    assert_eq!(page.hits[1].matched, MatchKind::Body);
}

#[test]
fn bigram_index_follows_insert_update_and_delete() {
    let (_dir, conn) = temp_db();
    let id = note_with_body(&conn, "搜索技巧", "无关正文");
    assert_eq!(
        hit_ids(&search::search(&conn, "搜索", 10, None).unwrap()),
        vec![id]
    );

    // UPDATE re-indexes: the old pair disappears, the new one appears.
    conn.execute("UPDATE nodes SET title = '索引技巧' WHERE id = ?1", [id])
        .unwrap();
    assert!(search::search(&conn, "搜索", 10, None)
        .unwrap()
        .hits
        .is_empty());
    assert_eq!(
        hit_ids(&search::search(&conn, "索引", 10, None).unwrap()),
        vec![id]
    );

    // DELETE (through the node cascade to its blocks) empties both mirrors.
    conn.execute("DELETE FROM nodes WHERE id = ?1", [id])
        .unwrap();
    assert!(search::search(&conn, "索引", 10, None)
        .unwrap()
        .hits
        .is_empty());
}

#[test]
fn block_content_update_reindexes_bigrams() {
    let (_dir, conn) = temp_db();
    let id = note_with_body(&conn, "无关标题", "正文包含中文搜索");

    let page = search::search(&conn, "搜索", 10, None).unwrap();
    assert_eq!(page.mode, SearchMode::Bigram);
    assert_eq!(hit_ids(&page), vec![id]);
    assert_eq!(page.hits[0].matched, MatchKind::Body);

    // The `blocks_bigram_au` trigger deletes the old pair and inserts the new
    // one; a body-only edit must move the note between pair indexes.
    conn.execute(
        "UPDATE blocks SET content = '正文包含中文索引' WHERE node_id = ?1",
        [id],
    )
    .unwrap();
    assert!(search::search(&conn, "搜索", 10, None)
        .unwrap()
        .hits
        .is_empty());
    let page = search::search(&conn, "索引", 10, None).unwrap();
    assert_eq!(hit_ids(&page), vec![id]);
    assert_eq!(page.hits[0].matched, MatchKind::Body);
}

#[test]
fn migration_backfills_the_bigram_index_for_an_old_vault() {
    let dir = tempdir().unwrap();
    let path = dir.path().join(".znotes").join("index.db");
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();

    // A version-1 database with rows that predate every FTS mirror.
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
            "INSERT INTO nodes (uid, type, title) VALUES ('legacy-cjk', 'note', '旧库里的搜索记录')",
            [],
        )
        .unwrap();
        let node_id = conn.last_insert_rowid();
        conn.execute(
            "INSERT INTO blocks (uid, node_id, type, content) \
             VALUES ('legacy-cjk-block', ?1, 'paragraph', '旧正文包含中文搜索片段')",
            params![node_id],
        )
        .unwrap();

        migrate(&mut conn).unwrap();
        assert_eq!(current_version(&conn).unwrap(), LATEST_VERSION);
    }

    // Re-open through the normal path; the triggers and the backfill must have
    // indexed the pre-existing rows already.
    let conn = open_db(&path).unwrap();
    let page = search::search(&conn, "搜索", 10, None).unwrap();
    assert_eq!(page.mode, SearchMode::Bigram);
    assert_eq!(
        page.hits.len(),
        1,
        "the migrated vault must be searchable immediately, hits were {:?}",
        page.hits
    );
    assert_eq!(page.hits[0].matched, MatchKind::Title);
    assert!(page.hits[0].snippet.contains("[搜索]"));
}

#[test]
fn punctuation_in_a_two_character_query_falls_back_to_the_prefix_index() {
    let (_dir, conn) = temp_db();
    let chinese = note_with_body(&conn, "中文标题", "无关正文");
    let text = note_with_body(&conn, "文本记录", "无关正文");
    let ascii = note_with_body(&conn, "alpha report", "无关正文");

    // The bigram index only stores adjacent alphanumeric pairs, so a query
    // that contains punctuation would silently match nothing there. It must
    // route to `unicode61`, whose query tokenizer drops the comma: `中，`
    // behaves like the prefix `中*` (the pre-N57 behaviour).
    let (mode, ids) = search_ids(&conn, "中，");
    assert_eq!(mode, SearchMode::Prefix);
    assert_eq!(ids, vec![chinese]);

    let (mode, ids) = search_ids(&conn, "，文");
    assert_eq!(mode, SearchMode::Prefix);
    assert_eq!(ids, vec![text]);

    let (mode, ids) = search_ids(&conn, "a，");
    assert_eq!(mode, SearchMode::Prefix);
    assert_eq!(ids, vec![ascii]);

    // The genuine bigram case is untouched: two real characters still match a
    // word in the middle of a longer run.
    let middle = note_with_body(&conn, "无关标题", "这是中文搜索内容");
    let (mode, ids) = search_ids(&conn, "搜索");
    assert_eq!(mode, SearchMode::Bigram);
    assert_eq!(ids, vec![middle]);
}

#[test]
fn migration_backfills_the_bigram_index_from_a_v2_vault() {
    let dir = tempdir().unwrap();
    let path = dir.path().join(".znotes").join("index.db");
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();

    // A version-2 database: the `unicode61` and `trigram` mirrors exist and
    // already index the rows, but the bigram mirrors do not exist yet.
    {
        let mut conn = Connection::open(&path).unwrap();
        conn.execute_batch(znotes_core::db::schema::SCHEMA_V1)
            .unwrap();
        conn.execute_batch(
            "CREATE TABLE schema_version (version INTEGER PRIMARY KEY, \
             applied_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))); \
             INSERT INTO schema_version (version) VALUES (1), (2);",
        )
        .unwrap();
        conn.execute_batch(znotes_core::db::schema::SCHEMA_V2)
            .unwrap();
        conn.execute(
            "INSERT INTO nodes (uid, type, title) VALUES ('v2-cjk', 'note', '旧库里的搜索记录')",
            [],
        )
        .unwrap();
        let node_id = conn.last_insert_rowid();
        conn.execute(
            "INSERT INTO blocks (uid, node_id, type, content) \
             VALUES ('v2-cjk-block', ?1, 'paragraph', '旧正文包含中文搜索片段')",
            params![node_id],
        )
        .unwrap();

        assert_eq!(current_version(&conn).unwrap(), 2);
        migrate(&mut conn).unwrap();
        assert_eq!(current_version(&conn).unwrap(), LATEST_VERSION);
    }

    // Migration 3's `INSERT … SELECT` backfill must have indexed rows that
    // predate the bigram mirrors; re-opening through the normal path proves
    // the upgraded vault is searchable immediately.
    let conn = open_db(&path).unwrap();
    let page = search::search(&conn, "搜索", 10, None).unwrap();
    assert_eq!(page.mode, SearchMode::Bigram);
    assert_eq!(
        page.hits.len(),
        1,
        "the v2 vault must be searchable after migration, hits were {:?}",
        page.hits
    );
    assert_eq!(page.hits[0].matched, MatchKind::Title);
    assert!(page.hits[0].snippet.contains("[搜索]"));
}

#[test]
fn two_character_ascii_queries_still_use_the_prefix_index() {
    let (_dir, conn) = temp_db();
    note_with_body(&conn, "Alpha report", "unrelated");

    let (mode, _) = search_ids(&conn, "al");
    assert_eq!(mode, SearchMode::Prefix);
}
