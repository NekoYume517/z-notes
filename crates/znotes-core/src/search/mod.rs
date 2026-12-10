//! Full-text search across note titles, bodies and tags (N11).
//!
//! Two FTS5 indexes back every searchable column (see
//! [`crate::db::schema::SCHEMA_V2`]): a `unicode61` mirror for word/prefix
//! queries and a `trigram` mirror for substring and CJK queries.
//! [`route::route_query`] decides which one answers, and [`search`] runs the
//! query against the matching pair of tables.
//!
//! Results are merged into one deterministic order:
//!
//! 1. **Title** matches, best BM25 first;
//! 2. **Tag** matches, by note id;
//! 3. **Body** matches, best BM25 first (a note appears once, with the snippet
//!    of its best-matching block).
//!
//! A note matched at several tiers appears only in the earliest one, so a title
//! hit always outranks the same note's body hit. Every hit carries a snippet of
//! the field that matched, with `[` `]` around each occurrence of the query
//! terms (tag hits render as `#tag` text). The snippet is rendered in Rust from
//! the stored text rather than by FTS5's `snippet()`; see below.
//!
//! Paging is offset-based: `cursor` is the opaque decimal offset returned as
//! `next_cursor` by the previous page, and `has_more` says whether another page
//! exists. Offsets deeper than [`MAX_OFFSET`] are rejected. Only live notes
//! (`deleted = 0 AND type = 'note'`) are searched.
//!
//! # Why the query runs in phases
//!
//! FTS5 orders by `bm25()` by scanning the whole posting list for the query
//! terms, and a joined `blocks`/`nodes` lookup inside that scan costs a random
//! row read per candidate. On a 10k-note vault that turned a 10 ms query into
//! 50 ms. Each tier therefore runs as:
//!
//! 1. a bare FTS5 query — `SELECT rowid, bm25(...) … ORDER BY rank LIMIT k` —
//!    with no joins, so the scan stays inside the index;
//! 2. one batched metadata read for the candidate rowids;
//! 3. one batched text read for the final page, from which snippets are built.
//!
//! FTS5's `snippet()` is deliberately not used: combined with a rowid filter it
//! rescans the query's posting list per call, which cost ~50 ms for a 50-row
//! page. Rendering in Rust is O(page) and produced the same `[` `]` markers.
//!
//! `k` over-fetches by a factor because a note can contribute several matching
//! blocks and deleted/non-note rows are filtered out after the FTS pass.

pub mod route;

use std::collections::HashSet;

use rusqlite::{params, params_from_iter, types::Value, Connection};
use serde::{Deserialize, Serialize};

use crate::db::view::{parse_json, Json};
use crate::tree::{TreeError, TreeResult};

pub use route::{route_query, RoutedQuery, SearchMode, MIN_SUBSTRING_CHARS};

/// Hits returned when the caller passes `limit = 0`.
pub const DEFAULT_LIMIT: u32 = 50;
/// Largest page [`search`] honours.
pub const MAX_LIMIT: u32 = 200;

/// Characters placed around each matched span in a snippet.
const SNIPPET_OPEN: char = '[';
const SNIPPET_CLOSE: char = ']';
const SNIPPET_ELLIPSIS: char = '…';
/// Target snippet width in characters, and how much context to keep before the
/// first match.
const SNIPPET_WIDTH: usize = 160;
const SNIPPET_LEAD: usize = 40;

/// Deepest offset a cursor may address; keeps one query's candidate list
/// bounded no matter what cursor a caller sends.
pub const MAX_OFFSET: usize = 10_000;

/// Candidate over-fetch factor: a note can own several matching blocks.
const OVERFETCH_FACTOR: usize = 4;
/// Smallest candidate batch, so a first page still has slack for filtering.
const OVERFETCH_MIN: usize = 64;
/// Largest candidate batch we ask FTS for in one pass (deep pages included).
const OVERFETCH_MAX: usize = MAX_OFFSET + MAX_LIMIT as usize + 1;
/// Placeholders per batched metadata query (stays well under SQLite's limit).
const METADATA_CHUNK: usize = 500;

const TITLE_UNICODE: &str = "nodes_fts";
const TITLE_TRIGRAM: &str = "nodes_fts_trigram";
const BODY_UNICODE: &str = "blocks_fts";
const BODY_TRIGRAM: &str = "blocks_fts_trigram";

/// Which part of a note matched.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MatchKind {
    Title,
    Tag,
    Body,
}

impl MatchKind {
    /// Stable wire spelling (`title` / `tag` / `body`).
    pub fn as_str(self) -> &'static str {
        match self {
            MatchKind::Title => "title",
            MatchKind::Tag => "tag",
            MatchKind::Body => "body",
        }
    }
}

/// One search result.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SearchHit {
    pub node_id: i64,
    /// Stable node identifier, for links and navigation.
    pub uid: String,
    pub title: String,
    /// Which tier produced this hit.
    pub matched: MatchKind,
    /// Snippet around the matched span, with `[` `]` markers.
    pub snippet: String,
    /// FTS5 BM25 score (lower is better); `0.0` for tag hits.
    pub rank: f64,
}

/// One page of search results.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SearchPage {
    pub hits: Vec<SearchHit>,
    /// Offset cursor for the next page, or `None` at the end.
    pub next_cursor: Option<String>,
    pub has_more: bool,
    /// The index that answered the query (`prefix` or `substring`).
    pub mode: SearchMode,
}

/// An internal hit before its snippet is resolved.
#[derive(Debug, Clone)]
struct Candidate {
    node_id: i64,
    uid: String,
    title: String,
    matched: MatchKind,
    rank: f64,
    /// FTS rowid (`nodes.id` or `blocks.id`); `0` for tag hits.
    rowid: i64,
    /// Pre-rendered snippet for tag hits.
    tag_snippet: Option<String>,
}

/// Search notes for `query`, returning one page of ranked hits.
///
/// A blank or punctuation-only query yields an empty page rather than an
/// error, so the UI can call this on every keystroke. `cursor` is the
/// `next_cursor` of the previous page; a malformed cursor is rejected as
/// invalid input.
pub fn search(
    conn: &Connection,
    query: &str,
    limit: u32,
    cursor: Option<&str>,
) -> TreeResult<SearchPage> {
    let limit = match limit {
        0 => DEFAULT_LIMIT,
        value if value > MAX_LIMIT => {
            return Err(TreeError::Invalid(format!(
                "search limit must not exceed {MAX_LIMIT}"
            )))
        }
        value => value,
    };
    let offset = parse_cursor(cursor)?;

    let routed = match route_query(query) {
        Some(routed) => routed,
        None => {
            return Ok(SearchPage {
                hits: Vec::new(),
                next_cursor: None,
                has_more: false,
                mode: SearchMode::Prefix,
            })
        }
    };

    let (title_table, body_table) = tables(routed.mode);
    let need = offset + limit as usize + 1;
    let mut collected: Vec<Candidate> = Vec::with_capacity(need);
    let mut seen: HashSet<i64> = HashSet::new();

    collect_title_hits(
        conn,
        title_table,
        &routed.match_expr,
        need,
        &mut seen,
        &mut collected,
    )?;
    if collected.len() < need {
        collect_tag_hits(conn, &routed.terms, need, &mut seen, &mut collected)?;
    }
    if collected.len() < need {
        collect_body_hits(
            conn,
            body_table,
            &routed.match_expr,
            need,
            &mut seen,
            &mut collected,
        )?;
    }

    let has_more = collected.len() > offset + limit as usize;
    let mut page: Vec<Candidate> = collected
        .into_iter()
        .skip(offset)
        .take(limit as usize)
        .collect();
    fill_snippets(conn, &routed.terms, &mut page)?;

    Ok(SearchPage {
        hits: page.into_iter().map(SearchHit::from).collect(),
        next_cursor: if has_more {
            Some((offset + limit as usize).to_string())
        } else {
            None
        },
        has_more,
        mode: routed.mode,
    })
}

impl From<Candidate> for SearchHit {
    fn from(candidate: Candidate) -> Self {
        SearchHit {
            node_id: candidate.node_id,
            uid: candidate.uid,
            title: candidate.title,
            matched: candidate.matched,
            snippet: candidate.tag_snippet.unwrap_or_default(),
            rank: candidate.rank,
        }
    }
}

/// The `(title, body)` FTS table names for a routing decision.
fn tables(mode: SearchMode) -> (&'static str, &'static str) {
    match mode {
        SearchMode::Prefix => (TITLE_UNICODE, BODY_UNICODE),
        SearchMode::Substring => (TITLE_TRIGRAM, BODY_TRIGRAM),
    }
}

/// Parse the opaque offset cursor (`None` / empty starts at zero).
fn parse_cursor(cursor: Option<&str>) -> TreeResult<usize> {
    let offset = match cursor.map(str::trim) {
        None | Some("") => 0,
        Some(raw) => raw
            .parse::<usize>()
            .map_err(|_| TreeError::Invalid(format!("invalid search cursor `{raw}`")))?,
    };
    if offset > MAX_OFFSET {
        return Err(TreeError::Invalid(format!(
            "search cursor is past the supported depth ({MAX_OFFSET})"
        )));
    }
    Ok(offset)
}

/// How many FTS candidates to ask for when `need` hits must survive filtering.
fn candidate_limit(need: usize) -> usize {
    need.saturating_mul(OVERFETCH_FACTOR)
        .clamp(OVERFETCH_MIN, OVERFETCH_MAX)
}

/// Run one FTS top-K query, returning `(rowid, rank)` in BM25 order.
fn fts_top_k(
    conn: &Connection,
    table: &str,
    match_expr: &str,
    limit: usize,
) -> TreeResult<Vec<(i64, f64)>> {
    let sql = format!(
        "SELECT rowid, bm25({table}) AS rank FROM {table} \
         WHERE {table} MATCH ?1 ORDER BY rank LIMIT ?2"
    );
    let mut stmt = conn.prepare(&sql)?;
    let rows = stmt.query_map(params![match_expr, limit as i64], |row| {
        Ok((row.get::<_, i64>(0)?, row.get::<_, f64>(1)?))
    })?;
    Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
}

fn collect_title_hits(
    conn: &Connection,
    table: &str,
    match_expr: &str,
    need: usize,
    seen: &mut HashSet<i64>,
    out: &mut Vec<Candidate>,
) -> TreeResult<()> {
    for limit in candidate_limits(need) {
        let candidates = fts_top_k(conn, table, match_expr, limit)?;
        let truncated = candidates.len() == limit;
        let mut added = 0;
        for chunk in candidates.chunks(METADATA_CHUNK) {
            let rowids: Vec<i64> = chunk.iter().map(|(rowid, _)| *rowid).collect();
            let metadata = node_metadata(conn, &rowids)?;
            for (rowid, rank) in chunk {
                let Some((uid, title, live)) = metadata.get(rowid) else {
                    continue;
                };
                if !live || !seen.insert(*rowid) {
                    continue;
                }
                added += 1;
                out.push(Candidate {
                    node_id: *rowid,
                    uid: uid.clone(),
                    title: title.clone(),
                    matched: MatchKind::Title,
                    rank: *rank,
                    rowid: *rowid,
                    tag_snippet: None,
                });
                if out.len() >= need {
                    return Ok(());
                }
            }
        }
        // A full batch with no additions means the tier is exhausted (or every
        // row was filtered); asking for more cannot help.
        if !truncated || added == 0 {
            break;
        }
    }
    Ok(())
}

/// Candidate limits to try in order: a first pass, then one wider retry.
fn candidate_limits(need: usize) -> Vec<usize> {
    let first = candidate_limit(need);
    if first >= OVERFETCH_MAX {
        vec![first.min(OVERFETCH_MAX)]
    } else {
        vec![first, OVERFETCH_MAX]
    }
}

/// `(uid, title, live)` for the given node ids.
fn node_metadata(
    conn: &Connection,
    ids: &[i64],
) -> TreeResult<std::collections::HashMap<i64, (String, String, bool)>> {
    let mut out = std::collections::HashMap::with_capacity(ids.len());
    for chunk in ids.chunks(METADATA_CHUNK) {
        let placeholders = placeholders(chunk.len());
        let sql = format!(
            "SELECT id, uid, title, deleted, type FROM nodes WHERE id IN ({placeholders})"
        );
        let mut stmt = conn.prepare(&sql)?;
        let mut rows = stmt.query(params_from_iter(chunk.iter()))?;
        while let Some(row) = rows.next()? {
            let id: i64 = row.get(0)?;
            let uid: String = row.get(1)?;
            let title: String = row.get(2)?;
            let deleted: i64 = row.get(3)?;
            let node_type: String = row.get(4)?;
            out.insert(id, (uid, title, deleted == 0 && node_type == "note"));
        }
    }
    Ok(out)
}

/// `(block_id, node_id, uid, title, live)` for the given block ids.
#[allow(clippy::type_complexity)]
fn block_metadata(
    conn: &Connection,
    ids: &[i64],
) -> TreeResult<std::collections::HashMap<i64, (i64, String, String, bool)>> {
    let mut out = std::collections::HashMap::with_capacity(ids.len());
    for chunk in ids.chunks(METADATA_CHUNK) {
        let placeholders = placeholders(chunk.len());
        let sql = format!(
            "SELECT b.id, b.node_id, n.uid, n.title, n.deleted, n.type \
             FROM blocks b JOIN nodes n ON n.id = b.node_id WHERE b.id IN ({placeholders})"
        );
        let mut stmt = conn.prepare(&sql)?;
        let mut rows = stmt.query(params_from_iter(chunk.iter()))?;
        while let Some(row) = rows.next()? {
            let block_id: i64 = row.get(0)?;
            let node_id: i64 = row.get(1)?;
            let uid: String = row.get(2)?;
            let title: String = row.get(3)?;
            let deleted: i64 = row.get(4)?;
            let node_type: String = row.get(5)?;
            out.insert(
                block_id,
                (node_id, uid, title, deleted == 0 && node_type == "note"),
            );
        }
    }
    Ok(out)
}

fn placeholders(count: usize) -> String {
    std::iter::repeat("?")
        .take(count)
        .collect::<Vec<_>>()
        .join(",")
}

/// Tag matches. Tags live in `node_attr_values` (the `tags` attribute) as a
/// JSON array, so they are matched with `LIKE` against each term; a note must
/// contain every term somewhere in its tag list.
///
/// The `CROSS JOIN` is deliberate: it pins the plan to
/// `idx_node_attr_values_attr` (attribute id first) instead of walking every
/// note and probing its attribute row, which is the same query an order of
/// magnitude slower on a 10k-note vault.
fn collect_tag_hits(
    conn: &Connection,
    terms: &[String],
    need: usize,
    seen: &mut HashSet<i64>,
    out: &mut Vec<Candidate>,
) -> TreeResult<()> {
    let Some(attribute_id) = tags_attribute_id(conn)? else {
        return Ok(());
    };
    let mut sql = String::from(
        "SELECT n.id, n.uid, n.title, v.value \
         FROM node_attr_values v CROSS JOIN nodes n \
         WHERE v.attribute_id = ?1 AND n.id = v.node_id \
           AND n.deleted = 0 AND n.type = 'note'",
    );
    let mut values: Vec<Value> = vec![Value::Integer(attribute_id)];
    for term in terms {
        sql.push_str(&format!(
            " AND v.value LIKE ?{} ESCAPE '\\'",
            values.len() + 1
        ));
        values.push(Value::Text(format!("%{}%", escape_like(term))));
    }
    sql.push_str(" ORDER BY n.id");

    let mut stmt = conn.prepare(&sql)?;
    let mut rows = stmt.query(params_from_iter(values.iter()))?;
    while out.len() < need {
        let Some(row) = rows.next()? else { break };
        let node_id: i64 = row.get(0)?;
        if !seen.insert(node_id) {
            continue;
        }
        let tags: String = row.get(3)?;
        out.push(Candidate {
            node_id,
            uid: row.get(1)?,
            title: row.get(2)?,
            matched: MatchKind::Tag,
            rank: 0.0,
            rowid: 0,
            tag_snippet: Some(tag_snippet(&tags, terms)),
        });
    }
    Ok(())
}

/// The id of the `tags` attribute, or `None` when the vault has no tags yet.
fn tags_attribute_id(conn: &Connection) -> TreeResult<Option<i64>> {
    use rusqlite::OptionalExtension;
    Ok(conn
        .query_row("SELECT id FROM attributes WHERE name = 'tags'", [], |row| {
            row.get(0)
        })
        .optional()?)
}

fn collect_body_hits(
    conn: &Connection,
    table: &str,
    match_expr: &str,
    need: usize,
    seen: &mut HashSet<i64>,
    out: &mut Vec<Candidate>,
) -> TreeResult<()> {
    for limit in candidate_limits(need) {
        let candidates = fts_top_k(conn, table, match_expr, limit)?;
        let truncated = candidates.len() == limit;
        let mut added = 0;
        for chunk in candidates.chunks(METADATA_CHUNK) {
            let rowids: Vec<i64> = chunk.iter().map(|(rowid, _)| *rowid).collect();
            let metadata = block_metadata(conn, &rowids)?;
            for (rowid, rank) in chunk {
                let Some((node_id, uid, title, live)) = metadata.get(rowid) else {
                    continue;
                };
                if !live || !seen.insert(*node_id) {
                    continue;
                }
                added += 1;
                out.push(Candidate {
                    node_id: *node_id,
                    uid: uid.clone(),
                    title: title.clone(),
                    matched: MatchKind::Body,
                    rank: *rank,
                    rowid: *rowid,
                    tag_snippet: None,
                });
                if out.len() >= need {
                    return Ok(());
                }
            }
        }
        if !truncated || added == 0 {
            break;
        }
    }
    Ok(())
}

/// Resolve the snippet text for the final page only.
///
/// Tag hits already carry their snippet. Title and body hits fetch their source
/// text (one batched read per tier) and build the snippet here. FTS5's own
/// `snippet()` is not used on purpose: combined with a rowid filter it rescans
/// the query's whole posting list once per call, which cost ~50 ms for a
/// 50-row page on a 10k-note vault. Rendering in Rust is O(page).
fn fill_snippets(
    conn: &Connection,
    terms: &[String],
    page: &mut [Candidate],
) -> TreeResult<()> {
    let mut node_ids = Vec::new();
    let mut block_ids = Vec::new();
    for candidate in page.iter() {
        match candidate.matched {
            MatchKind::Title => node_ids.push(candidate.node_id),
            MatchKind::Body => block_ids.push(candidate.rowid),
            MatchKind::Tag => {}
        }
    }

    let mut snippets = std::collections::HashMap::new();
    for chunk in node_ids.chunks(METADATA_CHUNK) {
        let sql = format!(
            "SELECT id, title FROM nodes WHERE id IN ({})",
            placeholders(chunk.len())
        );
        let mut stmt = conn.prepare(&sql)?;
        let mut rows = stmt.query(params_from_iter(chunk.iter()))?;
        while let Some(row) = rows.next()? {
            let id: i64 = row.get(0)?;
            let text: String = row.get(1)?;
            snippets.insert((MatchKind::Title, id), make_snippet(&text, terms));
        }
    }
    for chunk in block_ids.chunks(METADATA_CHUNK) {
        let sql = format!(
            "SELECT id, content FROM blocks WHERE id IN ({})",
            placeholders(chunk.len())
        );
        let mut stmt = conn.prepare(&sql)?;
        let mut rows = stmt.query(params_from_iter(chunk.iter()))?;
        while let Some(row) = rows.next()? {
            let id: i64 = row.get(0)?;
            let text: String = row.get(1)?;
            snippets.insert((MatchKind::Body, id), make_snippet(&text, terms));
        }
    }

    for candidate in page.iter_mut() {
        if candidate.matched == MatchKind::Tag {
            continue;
        }
        let key = match candidate.matched {
            MatchKind::Title => (MatchKind::Title, candidate.node_id),
            _ => (MatchKind::Body, candidate.rowid),
        };
        if let Some(snippet) = snippets.get(&key) {
            candidate.tag_snippet = Some(snippet.clone());
        }
    }
    Ok(())
}

/// Build a short snippet around the first term occurrence in `text`.
///
/// Terms are matched case-insensitively on the raw text (a superset of what the
/// tokenizer indexes, which is what a reader expects to see highlighted). When
/// no term occurs the snippet is the start of the text. Multi-byte characters
/// are never split: the window is measured in characters, and offsets from the
/// lowercased copy are only used when it is byte-for-byte the same length as
/// the original.
fn make_snippet(text: &str, terms: &[String]) -> String {
    let flat: String = text.split_whitespace().collect::<Vec<_>>().join(" ");
    if flat.is_empty() {
        return String::new();
    }
    let lowered = flat.to_lowercase();
    let aligned = lowered.len() == flat.len();

    let mut spans: Vec<(usize, usize)> = Vec::new();
    for term in terms {
        let needle = term.to_lowercase();
        if needle.is_empty() {
            continue;
        }
        let haystack = if aligned { lowered.as_str() } else { flat.as_str() };
        let mut from = 0;
        while let Some(offset) = haystack[from..].find(&needle) {
            let start = from + offset;
            let end = start + needle.len();
            if flat.is_char_boundary(start) && flat.is_char_boundary(end) {
                spans.push((start, end));
            }
            from = end;
            if spans.len() >= 32 {
                break;
            }
        }
    }
    spans.sort_by_key(|(start, _)| *start);
    spans.dedup();

    // Character offset of the first match, used to centre the window.
    let first_match = spans.first().map(|(start, _)| *start).unwrap_or(0);
    let chars: Vec<(usize, char)> = flat.char_indices().collect();
    let total = chars.len();

    let match_char = chars
        .iter()
        .position(|(byte, _)| *byte >= first_match)
        .unwrap_or(0);
    let start_char = match_char.saturating_sub(SNIPPET_LEAD);
    let end_char = (start_char + SNIPPET_WIDTH).min(total);

    let start_byte = chars[start_char].0;
    let end_byte = chars.get(end_char).map(|(byte, _)| *byte).unwrap_or(flat.len());

    let mut out = String::new();
    if start_char > 0 {
        out.push(SNIPPET_ELLIPSIS);
    }
    let mut cursor = start_byte;
    for (span_start, span_end) in spans {
        if span_start < start_byte || span_end > end_byte {
            continue;
        }
        if span_start > cursor {
            out.push_str(&flat[cursor..span_start]);
        }
        out.push(SNIPPET_OPEN);
        out.push_str(&flat[span_start..span_end]);
        out.push(SNIPPET_CLOSE);
        cursor = span_end;
    }
    if cursor < end_byte {
        out.push_str(&flat[cursor..end_byte]);
    }
    if end_char < total {
        out.push(SNIPPET_ELLIPSIS);
    }
    out
}

/// Render the tags that matched as `#tag` text.
fn tag_snippet(raw: &str, terms: &[String]) -> String {
    let tags = parse_json(raw)
        .ok()
        .and_then(|value| match value {
            Json::Array(items) => Some(
                items
                    .into_iter()
                    .filter_map(|item| item.as_str().map(str::to_string))
                    .collect::<Vec<_>>(),
            ),
            _ => None,
        })
        .unwrap_or_default();
    if tags.is_empty() {
        return raw.to_string();
    }
    let lowered: Vec<String> = terms.iter().map(|term| term.to_lowercase()).collect();
    let matched: Vec<String> = tags
        .iter()
        .filter(|tag| {
            let tag = tag.to_lowercase();
            lowered.iter().any(|term| tag.contains(term))
        })
        .map(|tag| format!("#{tag}"))
        .collect();
    if matched.is_empty() {
        tags.iter()
            .map(|tag| format!("#{tag}"))
            .collect::<Vec<_>>()
            .join(" ")
    } else {
        matched.join(" ")
    }
}

/// Escape `LIKE` wildcards so a literal `%` or `_` in a query is not a pattern.
fn escape_like(term: &str) -> String {
    let mut out = String::with_capacity(term.len());
    for ch in term.chars() {
        if matches!(ch, '%' | '_' | '\\') {
            out.push('\\');
        }
        out.push(ch);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn terms(items: &[&str]) -> Vec<String> {
        items.iter().map(|item| item.to_string()).collect()
    }

    #[test]
    fn snippet_marks_the_first_match_and_keeps_the_rest_of_the_text() {
        let snippet = make_snippet("leading words then the extraordinary marker", &terms(&["extraordinary"]));
        assert_eq!(snippet, "leading words then the [extraordinary] marker");
    }

    #[test]
    fn snippet_is_case_insensitive() {
        let snippet = make_snippet("The Quick Brown Fox", &terms(&["quick"]));
        assert_eq!(snippet, "The [Quick] Brown Fox");
    }

    #[test]
    fn snippet_without_a_match_starts_at_the_text() {
        let snippet = make_snippet("nothing to see here", &terms(&["absent"]));
        assert_eq!(snippet, "nothing to see here");
    }

    #[test]
    fn snippet_never_splits_multibyte_characters() {
        let text = "前面的内容 中文搜索引擎 后面的内容";
        let snippet = make_snippet(text, &terms(&["搜索引擎"]));
        assert!(snippet.contains("[搜索引擎]"), "snippet was {snippet:?}");
        assert!(std::str::from_utf8(snippet.as_bytes()).is_ok());
    }

    #[test]
    fn snippet_uses_a_byte_fallback_when_lowercasing_changes_length() {
        // `İ` (U+0130) lowercases to two code points, so the lowercased copy is
        // longer than the source; offsets must come from the source instead.
        let text = "İstanbul marker";
        let snippet = make_snippet(text, &terms(&["marker"]));
        assert!(snippet.contains("[marker]"), "snippet was {snippet:?}");
    }

    #[test]
    fn long_text_is_windowed_with_ellipses() {
        let text = format!("{} needle {}", "prefix ".repeat(60), "suffix ".repeat(60));
        let snippet = make_snippet(&text, &terms(&["needle"]));
        assert!(snippet.starts_with(SNIPPET_ELLIPSIS), "snippet was {snippet:?}");
        assert!(snippet.ends_with(SNIPPET_ELLIPSIS), "snippet was {snippet:?}");
        assert!(snippet.contains("[needle]"));
        assert!(snippet.chars().count() <= SNIPPET_WIDTH + 8);
    }

    #[test]
    fn like_wildcards_are_escaped() {
        assert_eq!(escape_like("100%_done"), r"100\%\_done");
        assert_eq!(escape_like("plain"), "plain");
    }
}
