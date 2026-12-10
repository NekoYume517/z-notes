//! Integration tests for the N23 search query syntax.
//!
//! Two layers are exercised against a freshly migrated, file-backed database:
//!
//! * the **parser** (also unit-tested in `src/search/parser.rs`), via
//!   [`znotes_core::search::parser::parse`]; and
//! * the **engine**, to prove the structured filters (`tag:` / `path:` /
//!   `ext:` / `-`) actually prune a real FTS result set while free terms keep
//!   the existing unicode61 / bigram / trigram routing.
//!
//! A 500-case fuzz pass asserts the parser and the engine never panic on
//! arbitrary input.

use rusqlite::{params, Connection};
use tempfile::tempdir;
use znotes_core::db::open_db;
use znotes_core::note;
use znotes_core::search::{self, parser, MatchKind};

fn temp_db() -> (tempfile::TempDir, Connection) {
    let dir = tempdir().unwrap();
    let conn = open_db(dir.path().join(".znotes").join("index.db")).unwrap();
    (dir, conn)
}

fn note_with_body(conn: &Connection, parent: Option<i64>, title: &str, body: &str) -> i64 {
    note::create_note(conn, parent, title, Some(body))
        .unwrap()
        .node
        .id
}

fn folder(conn: &Connection, parent: Option<i64>, title: &str) -> i64 {
    znotes_core::tree::create_node(conn, parent, "folder", title)
        .unwrap()
        .id
}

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

fn attach(conn: &Connection, node_id: i64, uid: &str, path: &str) {
    conn.execute(
        "INSERT INTO attachments (uid, node_id, hash, mime, size, path) \
         VALUES (?1, ?2, 'hash', 'application/octet-stream', 1, ?3)",
        params![uid, node_id, path],
    )
    .unwrap();
}

fn hit_ids(page: &search::SearchPage) -> Vec<i64> {
    page.hits.iter().map(|hit| hit.node_id).collect()
}

/* -------------------------------------------------------------------------- */
/* Parser surface                                                             */
/* -------------------------------------------------------------------------- */

#[test]
fn parser_splits_filters_from_free_terms() {
    let parsed = parser::parse("tag:工作 path:项目/子目录 ext:pdf \"精确短语\" -草稿 report");
    assert_eq!(parsed.tags, vec!["工作"]);
    assert_eq!(parsed.paths, vec!["项目/子目录"]);
    assert_eq!(parsed.exts, vec!["pdf"]);
    assert_eq!(parsed.terms, vec!["精确短语", "report"]);
    assert_eq!(parsed.excludes, vec!["草稿"]);
}

#[test]
fn malformed_syntax_degrades_to_plain_text() {
    // Unterminated quote, unknown prefix and empty prefix value all survive as
    // ordinary text instead of raising an error.
    for (raw, expected_contains) in [
        ("\"unterminated", "unterminated"),
        ("note:42", "note:42"),
        ("tag:", "tag:"),
    ] {
        let parsed = parser::parse(raw);
        assert!(
            parsed.terms.iter().any(|term| term.contains(expected_contains)),
            "raw {raw:?} parsed as {parsed:?}"
        );
        assert!(!parsed.has_filters(), "raw {raw:?} should carry no filters");
    }
}

/* -------------------------------------------------------------------------- */
/* Engine: structured filters                                                 */
/* -------------------------------------------------------------------------- */

#[test]
fn tag_filter_restricts_the_result_set() {
    let (_dir, conn) = temp_db();
    let tagged = note_with_body(&conn, None, "Quarterly report", "revenue grows");
    let untagged = note_with_body(&conn, None, "Other report", "revenue flat");
    assign_tags(&conn, tagged, &["工作/财务"]);

    let page = search::search(&conn, "tag:工作 report", 20, None).unwrap();
    assert_eq!(hit_ids(&page), vec![tagged]);
    assert_ne!(hit_ids(&page), vec![untagged]);
}

#[test]
fn filter_only_query_browses_tagged_notes() {
    let (_dir, conn) = temp_db();
    let tagged = note_with_body(&conn, None, "A note", "nothing special");
    let _other = note_with_body(&conn, None, "B note", "nothing special");
    assign_tags(&conn, tagged, &["工作"]);

    let page = search::search(&conn, "tag:工作", 20, None).unwrap();
    assert_eq!(hit_ids(&page), vec![tagged]);
    assert_eq!(page.hits[0].matched, MatchKind::Tag);
    assert!(page.hits[0].snippet.contains("工作"), "snippet {:?}", page.hits[0].snippet);
}

#[test]
fn path_filter_matches_an_ancestor_folder() {
    let (_dir, conn) = temp_db();
    let root = folder(&conn, None, "项目");
    let sub = folder(&conn, Some(root), "子目录");
    let inside = note_with_body(&conn, Some(sub), "路线图", "milestones and dates");
    let outside = note_with_body(&conn, None, "路线图 elsewhere", "milestones and dates");

    let page = search::search(&conn, "path:项目/子目录", 20, None).unwrap();
    assert_eq!(hit_ids(&page), vec![inside]);
    assert_ne!(hit_ids(&page), vec![outside]);

    // A shorter prefix of the same ancestor chain also matches.
    let page = search::search(&conn, "path:项目 路线图", 20, None).unwrap();
    assert_eq!(hit_ids(&page), vec![inside]);
}

#[test]
fn ext_filter_matches_attachment_extension() {
    let (_dir, conn) = temp_db();
    let pdf_note = note_with_body(&conn, None, "Report with pdf", "quarterly numbers");
    let png_note = note_with_body(&conn, None, "Report with png", "quarterly numbers");
    attach(&conn, pdf_note, "att-pdf", "notes/assets/report.pdf");
    attach(&conn, png_note, "att-png", "notes/assets/chart.png");

    let page = search::search(&conn, "ext:pdf report", 20, None).unwrap();
    assert_eq!(hit_ids(&page), vec![pdf_note]);
    assert_ne!(hit_ids(&page), vec![png_note]);
}

#[test]
fn exclude_term_removes_matching_notes() {
    let (_dir, conn) = temp_db();
    let keep = note_with_body(&conn, None, "Needle alpha", "body without the noise word");
    let drop = note_with_body(&conn, None, "Needle beta", "body mentions draft explicitly");

    let page = search::search(&conn, "needle -draft", 20, None).unwrap();
    assert_eq!(hit_ids(&page), vec![keep]);
    assert_ne!(hit_ids(&page), vec![drop]);
}

#[test]
fn quoted_phrase_requires_contiguity() {
    let (_dir, conn) = temp_db();
    let exact = note_with_body(&conn, None, "Titled", "the alpha beta sequence appears");
    let loose = note_with_body(&conn, None, "Titled", "alpha then something then beta");

    let page = search::search(&conn, "\"alpha beta\"", 20, None).unwrap();
    assert_eq!(hit_ids(&page), vec![exact]);
    assert_ne!(hit_ids(&page), vec![loose]);
}

#[test]
fn filters_combine_with_free_text_and_do_not_error_on_syntax() {
    let (_dir, conn) = temp_db();
    let a = note_with_body(&conn, None, "Index design", "search engine notes");
    assign_tags(&conn, a, &["archive"]);

    // A mix of a filter and a free prefix term still returns the tagged note.
    let page = search::search(&conn, "tag:archive sear", 20, None).unwrap();
    assert_eq!(hit_ids(&page), vec![a]);

    // Purely syntactic fragments must not raise.
    for query in ["tag:", "path:", "ext:", "-\"", ":", "tag:\"", "-"] {
        search::search(&conn, query, 10, None)
            .unwrap_or_else(|error| panic!("query {query:?} failed: {error}"));
    }
}

/* -------------------------------------------------------------------------- */
/* Fuzz                                                                       */
/* -------------------------------------------------------------------------- */

/// Deterministic xorshift so the fuzz corpus is reproducible.
struct Rng(u64);

impl Rng {
    fn next(&mut self) -> u64 {
        let mut x = self.0;
        x ^= x << 13;
        x ^= x >> 7;
        x ^= x << 17;
        self.0 = x;
        x
    }
}

#[test]
fn fuzz_500_random_inputs_never_panic() {
    let (_dir, conn) = temp_db();
    note_with_body(&conn, None, "Alpha needle", "beta gamma body text");
    let folder = folder(&conn, None, "项目");
    let child = note_with_body(&conn, Some(folder), "中文搜索笔记", "正文包含搜索引擎");
    assign_tags(&conn, child, &["工作"]);

    // Bytes that stress the tokenizer: quotes, prefixes, negation, separators,
    // CJK and punctuation, plus spaces.
    let alphabet: Vec<char> = "ab1 中文搜索:\"-/.\\.%_()[]".chars().collect();
    let mut rng = Rng(0x9E37_79B9_7F4A_7C15);

    for _ in 0..500 {
        let len = (rng.next() % 24) as usize;
        let mut query = String::with_capacity(len);
        for _ in 0..len {
            let idx = (rng.next() as usize) % alphabet.len();
            query.push(alphabet[idx]);
        }
        // The parser must be total.
        let _ = parser::parse(&query);
        // The engine must never error or panic on arbitrary input.
        search::search(&conn, &query, 10, None)
            .unwrap_or_else(|error| panic!("fuzz query {query:?} failed: {error}"));
    }
}
