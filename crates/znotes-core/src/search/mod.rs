//! Full-text search across note titles, bodies and tags (N11, N57).
//!
//! Three FTS5 indexes back every searchable column: a `unicode61` mirror for
//! word/prefix queries and a `trigram` mirror for substring queries (both from
//! [`crate::db::schema::SCHEMA_V2`]), plus a `bigram` mirror that indexes
//! adjacent CJK character pairs ([`crate::db::schema::SCHEMA_V3`], see
//! [`bigram`]) so a two-character Chinese query matches anywhere in a run of
//! Han characters. [`route::route_query`] decides which one answers, and
//! [`search`] runs the query against the matching pair of tables.
//!
//! Results are merged into one deterministic order:
//!
//! 1. **Title** matches, best BM25 first;
//! 2. **Tag** matches, by note id;
//! 3. **Body** matches, best BM25 first (a note appears once, with the snippet
//!    of its best-matching block);
//! 4. **Attachment** matches (N47), by note id — a note that matched only
//!    through the OCR text of one of its attachments. Ranked after body hits.
//!
//! A note matched at several tiers appears only in the earliest one, so a title
//! hit always outranks the same note's body hit, and any note or body hit
//! outranks the same note's attachment hit. Every hit carries a snippet of
//! the field that matched, with `[` `]` around each occurrence of the query
//! terms (tag hits render as `#tag` text). Literal `[`, `]` and `\` in the body
//! are escaped (`\[`, `\]`, `\\`) so a note containing `array[0]` is never
//! misread as a highlight. Multi-term hits are ordered by tier
//! and then note id rather than BM25, since several posting lists are being
//! intersected.
//!
//! # Multi-term queries match the whole note
//!
//! A query with several whitespace-separated terms is **AND over the note**,
//! not over one field: every term must occur somewhere in the note, but the
//! terms may live in different fields or different blocks. The engine collects
//! each term's matching notes separately and intersects those sets. A note is
//! ranked into the earliest tier any term reached (title, then tag, then body)
//! and its snippet comes from that tier, so the snippet highlights the terms
//! that appear there (the others are elsewhere in the note).
//!
//! # Snippets
//!
//! Snippets are rendered in Rust from the stored text rather than by FTS5's
//! `snippet()`. Only a window around the first match is flattened and marked,
//! so a 1 MiB block costs a windowed render rather than a full-text rebuild.
//! Matching spans are merged before rendering (overlapping terms never repeat
//! text), and a prefix query marks the whole token the way FTS tokenises it:
//! `se` highlights `[search]` but not the `se` inside `please`.
//!
//! # Paging
//!
//! Paging is offset-based: `cursor` is the opaque decimal offset returned as
//! `next_cursor` by the previous page, and `has_more` says whether another page
//! exists. A cursor may address up to [`MAX_CURSOR`] (one full page past
//! [`MAX_OFFSET`]); a page whose next cursor would exceed it reports
//! `has_more = false` instead of handing back an unusable cursor. Only live
//! notes (`deleted = 0 AND type = 'note'`) are searched.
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
//! blocks and deleted/non-note rows are filtered out after the FTS pass. A
//! batch that is entirely filtered is retried at [`OVERFETCH_MAX`] rather than
//! treated as exhaustion; only an FTS result shorter than the requested limit
//! proves the tier is exhausted.
//!
//! # Bounded depth and the filtered-row ceiling
//!
//! The `deleted = 0 AND type = 'note'` predicate is applied *after* the FTS
//! pass, not inside it. Both FTS mirrors are contentless (`content = ''`), so
//! pushing the predicate down would mean joining `nodes` (or `blocks` then
//! `nodes`) back into the ranked scan — exactly the per-candidate random read
//! the phased design above exists to avoid, which cost ~5x on a 10k-note vault.
//! Instead a batch made entirely of filtered rows is retried once at
//! [`OVERFETCH_MAX`] (`10_401` rows).
//!
//! That retry is a hard ceiling, and it is the documented limit of this
//! design: if **at least `10_401` (≥ `10_401`)** deleted notes or folders match
//! the query *and all of them rank ahead of the live notes*, the live notes
//! past that prefix are never reached, so a page can come back empty even
//! though live matches exist. The ceiling is deliberately tied to the deepest
//! addressable cursor ([`MAX_CURSOR`] = `MAX_OFFSET + MAX_LIMIT` = `10_200`;
//! the over-fetch is `MAX_CURSOR + MAX_LIMIT + 1` = `10_401`), so it hides
//! nothing a caller could otherwise page to. This behaviour is pinned by
//! `deleted_prefix_beyond_overfetch_max_hides_live_results` in
//! `tests/search_fts.rs`; it is a contract, not a bug to "fix" by re-joining
//! the rank scan.

pub mod bigram;
pub mod parser;
pub mod route;

use std::collections::{HashMap, HashSet};

use rusqlite::{params, params_from_iter, types::Value, Connection};
use serde::{Deserialize, Serialize};

use crate::db::view::{parse_json, Json};
use crate::tree::{TreeError, TreeResult};

pub use parser::ParsedQuery;
pub use route::{route_query, route_terms, RoutedQuery, SearchMode, MIN_SUBSTRING_CHARS};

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
/// Upper bound on marked spans per snippet, so a pathological query stays
/// bounded.
const MAX_SPANS: usize = 64;

/// Nominal depth bound. It sizes the candidate window so one query's list
/// stays bounded; a cursor may still address one full page past it (see
/// [`MAX_CURSOR`]) so a page starting here can hand out a complete next page.
pub const MAX_OFFSET: usize = 10_000;

/// Deepest cursor value [`search`] accepts: [`MAX_OFFSET`] plus one maximum
/// page. A page starting at [`MAX_OFFSET`] can therefore still hand out a full
/// following page, while a cursor deeper than this is rejected as invalid.
pub const MAX_CURSOR: usize = MAX_OFFSET + MAX_LIMIT as usize;

/// Candidate over-fetch factor: a note can own several matching blocks.
const OVERFETCH_FACTOR: usize = 4;
/// Smallest candidate batch, so a first page still has slack for filtering.
const OVERFETCH_MIN: usize = 64;
/// Largest candidate batch we ask FTS for in one pass (deep pages included).
const OVERFETCH_MAX: usize = MAX_CURSOR + MAX_LIMIT as usize + 1;
/// Placeholders per batched metadata query (stays well under SQLite's limit).
const METADATA_CHUNK: usize = 500;

const TITLE_UNICODE: &str = "nodes_fts";
const TITLE_TRIGRAM: &str = "nodes_fts_trigram";
const TITLE_BIGRAM: &str = "nodes_fts_bigram";
const BODY_UNICODE: &str = "blocks_fts";
const BODY_TRIGRAM: &str = "blocks_fts_trigram";
const BODY_BIGRAM: &str = "blocks_fts_bigram";

/// Which part of a note matched.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MatchKind {
    Title,
    Tag,
    Body,
    /// The note was matched only through the OCR text of one of its attachments
    /// (N47). Ranked after body hits.
    Attachment,
}

impl MatchKind {
    /// Stable wire spelling (`title` / `tag` / `body` / `attachment`).
    pub fn as_str(self) -> &'static str {
        match self {
            MatchKind::Title => "title",
            MatchKind::Tag => "tag",
            MatchKind::Body => "body",
            MatchKind::Attachment => "attachment",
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
    /// Snippet around the matched span, with `[` `]` markers around hits and
    /// literal `[`/`]`/`\` escaped as `\[`/`\]`/`\\`.
    pub snippet: String,
    /// FTS5 BM25 score (lower is better); `0.0` for tag hits and for
    /// multi-term hits, which order by tier and note id instead.
    pub rank: f64,
}

/// One page of search results.
///
/// # Bounded depth
///
/// Paging is offset-based and bottoms out at [`MAX_CURSOR`]: `has_more` is
/// `false` once the next cursor would pass it, so a caller never receives an
/// unusable cursor and never pages deeper than `MAX_OFFSET + MAX_LIMIT`.
///
/// The candidate window that backs those pages is capped at `10_401` rows (see
/// the module docs on the filtered-row ceiling). If at least `10_401`
/// (≥ `10_401`) deleted notes or folders match the query and all rank ahead of
/// the live notes, some live matches are unreachable — the page can be empty
/// even though live matches exist. This is the documented limit of the current
/// (never-re-join-the-rank-scan) design, not a defect: it sits exactly at the
/// deepest cursor a caller could page to.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SearchPage {
    pub hits: Vec<SearchHit>,
    /// Offset cursor for the next page, or `None` at the end.
    pub next_cursor: Option<String>,
    pub has_more: bool,
    /// The index that answered the query (`prefix`, `bigram` or `substring`).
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

    // N23: split the query into free terms and structured filters. Free terms
    // still drive the FTS routing unchanged; filters prune the result set.
    let parsed = parser::parse(query);
    if parsed.is_empty() {
        return Ok(empty_page());
    }
    let allow = resolve_allow_set(conn, &parsed)?;
    let deny = resolve_excludes(conn, &parsed)?;
    let filtered = allow.is_some() || !deny.is_empty();

    // A candidate is kept only when it survives every structured constraint.
    // This predicate is threaded into the single-term collection loop so the
    // engine over-fetches *and filters* together, instead of collecting a fixed
    // candidate window and pruning it afterwards (which could silently return
    // fewer than a page while reporting `has_more = false`).
    let accept = |id: i64| {
        !deny.contains(&id) && allow.as_ref().map_or(true, |set| set.contains(&id))
    };

    let routed = route_terms(&parsed.terms);

    let (mode, terms, mut collected, multi_term): (SearchMode, Vec<String>, Vec<Candidate>, bool) =
        match routed {
            Some(routed) => {
                let (title_table, body_table) = tables(routed.mode);
                // Keep one hit past the page so `has_more` can be reported
                // truthfully; the collection loop widens its FTS window until
                // it has gathered this many *accepted* candidates or exhausts
                // the tier at `OVERFETCH_MAX`.
                let need = offset.saturating_add(limit as usize).saturating_add(1);
                let multi_term = routed.terms.len() > 1;
                let collected = if multi_term {
                    // Multi-term queries are AND over the whole note, not over one field.
                    collect_multi_term_hits(conn, title_table, body_table, &routed.terms)?
                } else {
                    collect_single_term_hits(conn, title_table, body_table, &routed, need, &accept)?
                };
                (routed.mode, routed.terms, collected, multi_term)
            }
            None => {
                // Filter-only query (`tag:工作` with no free text): browse the
                // notes the structured filters allow.
                let collected = match allow.as_ref() {
                    Some(set) => filter_only_candidates(conn, set, &deny, &parsed)?,
                    None => Vec::new(),
                };
                (SearchMode::Prefix, Vec::new(), collected, false)
            }
        };

    // Multi-term candidates are filtered here (they are collected as a full
    // intersection); single-term candidates already passed `accept` in the
    // collection loop, so this retain is a harmless no-op for them.
    if filtered {
        collected.retain(|candidate| accept(candidate.node_id));
    }

    // N47: attachment OCR text lives outside the note indexes (`nodes_fts` /
    // `blocks_fts`), so it is merged in here as the lowest tier — after body —
    // by mapping each matching attachment to its owning note. A note already
    // matched by title/tag/body keeps that earlier tier. Best-effort: an
    // attachment-index error must never break ordinary note search.
    #[cfg(feature = "ocr")]
    if !terms.is_empty() {
        // Ask for enough bridge hits to fill this page even after de-duplicating
        // notes that already matched above (one hit per note at most).
        let bridge_limit = offset
            .saturating_add(limit as usize)
            .saturating_add(1)
            .min(MAX_CURSOR + MAX_LIMIT as usize);
        if let Ok(bridged) = crate::ocr::search_bridge(conn, &terms, bridge_limit) {
            let mut present: HashSet<i64> =
                collected.iter().map(|candidate| candidate.node_id).collect();
            for hit in bridged {
                if !present.insert(hit.node_id) {
                    continue;
                }
                if filtered
                    && (deny.contains(&hit.node_id)
                        || allow.as_ref().is_some_and(|set| !set.contains(&hit.node_id)))
                {
                    continue;
                }
                collected.push(Candidate {
                    node_id: hit.node_id,
                    uid: hit.uid,
                    title: hit.title,
                    matched: MatchKind::Attachment,
                    rank: 0.0,
                    rowid: 0,
                    tag_snippet: Some(hit.snippet),
                });
            }
        }
    }

    let next_offset = offset + limit as usize;
    // A cursor that would exceed the supported depth is not handed out.
    let has_more = collected.len() > next_offset && next_offset <= MAX_CURSOR;
    let mut page: Vec<Candidate> = collected
        .into_iter()
        .skip(offset)
        .take(limit as usize)
        .collect();
    if multi_term {
        // The multi-term intersection carries ids only; resolve the page's
        // names after slicing so a 10k-note intersection does not allocate
        // every uid/title it will discard.
        fill_hit_metadata(conn, &mut page)?;
    }
    // Filter-only candidates already carry their own snippet; only the text
    // search needs to render one.
    if !terms.is_empty() {
        fill_snippets(conn, &terms, mode, &mut page)?;
    }

    Ok(SearchPage {
        hits: page.into_iter().map(SearchHit::from).collect(),
        next_cursor: if has_more {
            Some(next_offset.to_string())
        } else {
            None
        },
        has_more,
        mode,
    })
}

/// An empty page (blank query, punctuation only, or nothing matched).
fn empty_page() -> SearchPage {
    SearchPage {
        hits: Vec::new(),
        next_cursor: None,
        has_more: false,
        mode: SearchMode::Prefix,
    }
}

/* -------------------------------------------------------------------------- */
/* Structured filters (N23)                                                   */
/* -------------------------------------------------------------------------- */

/// One row of `nodes`, kept for path resolution.
struct NodeRow {
    parent: Option<i64>,
    title: String,
    node_type: String,
    deleted: bool,
}

/// The set of notes allowed by the positive filters, or `None` when there are
/// none (so every note is allowed).
fn resolve_allow_set(
    conn: &Connection,
    parsed: &ParsedQuery,
) -> TreeResult<Option<HashSet<i64>>> {
    let mut allow: Option<HashSet<i64>> = None;
    for tag in &parsed.tags {
        intersect_sets(&mut allow, nodes_with_tag(conn, tag)?);
    }
    if !parsed.paths.is_empty() {
        let nodes = load_nodes(conn)?;
        for path in &parsed.paths {
            intersect_sets(&mut allow, nodes_under_path(&nodes, path));
        }
    }
    for ext in &parsed.exts {
        intersect_sets(&mut allow, nodes_with_extension(conn, ext)?);
    }
    Ok(allow)
}

/// Keep only ids present in `set`; the first set seeds the slot.
fn intersect_sets(slot: &mut Option<HashSet<i64>>, set: HashSet<i64>) {
    match slot {
        None => *slot = Some(set),
        Some(existing) => existing.retain(|id| set.contains(id)),
    }
}

/// The notes that must be subtracted for every `-` term.
fn resolve_excludes(conn: &Connection, parsed: &ParsedQuery) -> TreeResult<HashSet<i64>> {
    let mut deny = HashSet::new();
    for term in &parsed.excludes {
        collect_term_node_ids(conn, term, &mut deny)?;
    }
    Ok(deny)
}

/// Every live note id whose title, tags or body matches `term`.
fn collect_term_node_ids(
    conn: &Connection,
    term: &str,
    out: &mut HashSet<i64>,
) -> TreeResult<()> {
    let Some(routed) = route_query(term) else {
        return Ok(());
    };
    let (title_table, body_table) = tables(routed.mode);

    let sql = format!("SELECT rowid FROM {title_table} WHERE {title_table} MATCH ?1");
    let mut stmt = conn.prepare(&sql)?;
    let rows = stmt.query_map(params![routed.match_expr], |row| row.get::<_, i64>(0))?;
    for row in rows {
        out.insert(row?);
    }

    let sql = format!("SELECT rowid FROM {body_table} WHERE {body_table} MATCH ?1");
    let mut stmt = conn.prepare(&sql)?;
    let rows = stmt.query_map(params![routed.match_expr], |row| row.get::<_, i64>(0))?;
    let block_ids: Vec<i64> = rows.collect::<rusqlite::Result<_>>()?;
    for chunk in block_ids.chunks(METADATA_CHUNK) {
        let placeholders = placeholders(chunk.len());
        let sql = format!("SELECT node_id FROM blocks WHERE id IN ({placeholders})");
        let mut stmt = conn.prepare(&sql)?;
        let rows = stmt.query_map(params_from_iter(chunk.iter()), |row| row.get::<_, i64>(0))?;
        for row in rows {
            out.insert(row?);
        }
    }

    if let Some(attribute_id) = tags_attribute_id(conn)? {
        let pattern = format!("%{}%", escape_like(term));
        let mut stmt = conn.prepare(
            "SELECT node_id FROM node_attr_values \
             WHERE attribute_id = ?1 AND value LIKE ?2 ESCAPE '\\'",
        )?;
        let rows = stmt.query_map(params![attribute_id, pattern], |row| row.get::<_, i64>(0))?;
        for row in rows {
            out.insert(row?);
        }
    }
    Ok(())
}

/// Live notes carrying `tag` (exact or a descendant of it).
fn nodes_with_tag(conn: &Connection, tag: &str) -> TreeResult<HashSet<i64>> {
    let Some(attribute_id) = tags_attribute_id(conn)? else {
        return Ok(HashSet::new());
    };
    let lowered = tag.to_lowercase();
    let prefixed = format!("{lowered}/");
    let mut stmt =
        conn.prepare("SELECT node_id, value FROM node_attr_values WHERE attribute_id = ?1")?;
    let rows = stmt.query_map(params![attribute_id], |row| {
        Ok((row.get::<_, i64>(0)?, row.get::<_, Option<String>>(1)?))
    })?;
    let mut out = HashSet::new();
    for row in rows {
        let (node_id, value) = row?;
        let Some(raw) = value else { continue };
        if parse_tags(&raw)
            .into_iter()
            .any(|candidate| {
                let lowered_candidate = candidate.to_lowercase();
                lowered_candidate == lowered || lowered_candidate.starts_with(&prefixed)
            })
        {
            out.insert(node_id);
        }
    }
    Ok(out)
}

/// Live notes whose ancestor folder path matches `want`.
fn nodes_under_path(nodes: &HashMap<i64, NodeRow>, want: &str) -> HashSet<i64> {
    let lowered = want.to_lowercase();
    let prefixed = format!("{lowered}/");
    let mut out = HashSet::new();
    for (&id, row) in nodes {
        if row.deleted || row.node_type != "note" {
            continue;
        }
        let path = ancestor_path(nodes, id).to_lowercase();
        if path == lowered || path.starts_with(&prefixed) {
            out.insert(id);
        }
    }
    out
}

/// Live notes with an attachment whose stored path ends in `.ext`.
fn nodes_with_extension(conn: &Connection, ext: &str) -> TreeResult<HashSet<i64>> {
    let suffix = format!(".{}", ext.to_lowercase());
    let mut stmt = conn.prepare("SELECT node_id, path FROM attachments")?;
    let rows = stmt.query_map([], |row| {
        Ok((row.get::<_, i64>(0)?, row.get::<_, String>(1)?))
    })?;
    let mut out = HashSet::new();
    for row in rows {
        let (node_id, path) = row?;
        if path.to_lowercase().ends_with(&suffix) {
            out.insert(node_id);
        }
    }
    Ok(out)
}

/// Load every node into a map for ancestor-path resolution.
fn load_nodes(conn: &Connection) -> TreeResult<HashMap<i64, NodeRow>> {
    let mut stmt = conn.prepare("SELECT id, parent_id, title, type, deleted FROM nodes")?;
    let rows = stmt.query_map([], |row| {
        Ok((
            row.get::<_, i64>(0)?,
            row.get::<_, Option<i64>>(1)?,
            row.get::<_, String>(2)?,
            row.get::<_, String>(3)?,
            row.get::<_, i64>(4)?,
        ))
    })?;
    let mut map = HashMap::new();
    for row in rows {
        let (id, parent, title, node_type, deleted) = row?;
        map.insert(
            id,
            NodeRow {
                parent,
                title,
                node_type,
                deleted: deleted != 0,
            },
        );
    }
    Ok(map)
}

/// The root-first `/`-joined titles of a node's ancestors (empty at the root).
fn ancestor_path(nodes: &HashMap<i64, NodeRow>, id: i64) -> String {
    let mut parts: Vec<&str> = Vec::new();
    let mut cursor = nodes.get(&id).and_then(|row| row.parent);
    let mut depth = 0;
    while let Some(parent) = cursor {
        depth += 1;
        // Guard against a corrupted (cyclic) parent chain.
        if depth > 256 {
            break;
        }
        let Some(row) = nodes.get(&parent) else { break };
        parts.push(row.title.as_str());
        cursor = row.parent;
    }
    parts.reverse();
    parts.join("/")
}

/// Decode a `node_attr_values` tags value (a JSON array of strings).
fn parse_tags(raw: &str) -> Vec<String> {
    parse_json(raw)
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
        .unwrap_or_default()
}

/// Candidates for a filter-only query, ordered by note id.
fn filter_only_candidates(
    conn: &Connection,
    allowed: &HashSet<i64>,
    deny: &HashSet<i64>,
    parsed: &ParsedQuery,
) -> TreeResult<Vec<Candidate>> {
    let mut ids: Vec<i64> = allowed
        .iter()
        .copied()
        .filter(|id| !deny.contains(id))
        .collect();
    ids.sort_unstable();
    let metadata = node_metadata(conn, &ids)?;
    let tag_snippet = if parsed.tags.is_empty() {
        String::new()
    } else {
        parsed
            .tags
            .iter()
            .map(|tag| format!("#{tag}"))
            .collect::<Vec<_>>()
            .join(" ")
    };
    let matched = if parsed.tags.is_empty() {
        MatchKind::Body
    } else {
        MatchKind::Tag
    };
    let mut out = Vec::with_capacity(ids.len());
    for id in ids {
        let Some((uid, title, live)) = metadata.get(&id) else {
            continue;
        };
        if !live {
            continue;
        }
        out.push(Candidate {
            node_id: id,
            uid: uid.clone(),
            title: title.clone(),
            matched,
            rank: 0.0,
            rowid: 0,
            tag_snippet: Some(tag_snippet.clone()),
        });
    }
    Ok(out)
}

/* -------------------------------------------------------------------------- */
/* Single-term collection                                                       */
/* -------------------------------------------------------------------------- */

/// The single-term tiered collection: title, then tag, then body.
///
/// `accept` is the structured-filter predicate (`tag:` / `path:` / `ext:` /
/// `-`). Candidates that fail it are skipped *during* collection, so the tier's
/// candidate window keeps widening until `need` accepted hits are gathered or
/// the index is exhausted at [`OVERFETCH_MAX`] — the same grow-and-retry loop
/// the tiers already use to skip deleted rows. This is what stops a rare tag on
/// a common word from silently truncating a page.
fn collect_single_term_hits(
    conn: &Connection,
    title_table: &str,
    body_table: &str,
    routed: &RoutedQuery,
    need: usize,
    accept: &dyn Fn(i64) -> bool,
) -> TreeResult<Vec<Candidate>> {
    let mut collected: Vec<Candidate> = Vec::with_capacity(need.min(OVERFETCH_MAX));
    let mut seen: HashSet<i64> = HashSet::new();

    collect_title_hits(
        conn,
        title_table,
        &routed.match_expr,
        need,
        &mut seen,
        &mut collected,
        accept,
    )?;
    if collected.len() < need {
        collect_tag_hits(conn, &routed.terms, need, &mut seen, &mut collected, accept)?;
    }
    if collected.len() < need {
        collect_body_hits(
            conn,
            body_table,
            &routed.match_expr,
            need,
            &mut seen,
            &mut collected,
            accept,
        )?;
    }
    Ok(collected)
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
        SearchMode::Bigram => (TITLE_BIGRAM, BODY_BIGRAM),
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
    if offset > MAX_CURSOR {
        return Err(TreeError::Invalid(format!(
            "search cursor is past the supported depth ({MAX_CURSOR})"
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
    // FTS5 orders equal-rank rows by rowid, which keeps a paginated walk
    // stable even though the candidate limit grows between pages.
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
    accept: &dyn Fn(i64) -> bool,
) -> TreeResult<()> {
    for limit in candidate_limits(need) {
        let candidates = fts_top_k(conn, table, match_expr, limit)?;
        let truncated = candidates.len() == limit;
        for chunk in candidates.chunks(METADATA_CHUNK) {
            let rowids: Vec<i64> = chunk.iter().map(|(rowid, _)| *rowid).collect();
            let metadata = node_metadata(conn, &rowids)?;
            for (rowid, rank) in chunk {
                let Some((uid, title, live)) = metadata.get(rowid) else {
                    continue;
                };
                if !live || !seen.insert(*rowid) || !accept(*rowid) {
                    continue;
                }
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
        // Only a short batch proves the tier is exhausted. A full batch made
        // entirely of filtered rows (deleted notes, folders, or rows rejected by
        // the structured filters) must be retried wider, otherwise those rows
        // starve every live result.
        if !truncated {
            break;
        }
    }
    Ok(())
}

/// Candidate limits to try in order: a first pass, then geometrically wider
/// retries up to [`OVERFETCH_MAX`].
///
/// A full batch that yields too few accepted candidates means rows ahead of the
/// live matches were filtered out (deleted notes, folders, or rows rejected by
/// the structured filters). Retrying at a wider window keeps growing until the
/// page fills or the depth ceiling is reached.
fn candidate_limits(need: usize) -> Vec<usize> {
    let first = candidate_limit(need);
    if first >= OVERFETCH_MAX {
        return vec![OVERFETCH_MAX];
    }
    let mut limits = Vec::new();
    let mut next = first;
    loop {
        limits.push(next);
        if next >= OVERFETCH_MAX {
            break;
        }
        next = next
            .saturating_mul(OVERFETCH_FACTOR)
            .max(next.saturating_add(1))
            .min(OVERFETCH_MAX);
    }
    limits
}

/// `(uid, title, live)` for the given node ids.
fn node_metadata(
    conn: &Connection,
    ids: &[i64],
) -> TreeResult<HashMap<i64, (String, String, bool)>> {
    let mut out = HashMap::with_capacity(ids.len());
    for chunk in ids.chunks(METADATA_CHUNK) {
        let placeholders = placeholders(chunk.len());
        let sql =
            format!("SELECT id, uid, title, deleted, type FROM nodes WHERE id IN ({placeholders})");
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
) -> TreeResult<HashMap<i64, (i64, String, String, bool)>> {
    let mut out = HashMap::with_capacity(ids.len());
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
    accept: &dyn Fn(i64) -> bool,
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
        if !seen.insert(node_id) || !accept(node_id) {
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
    accept: &dyn Fn(i64) -> bool,
) -> TreeResult<()> {
    for limit in candidate_limits(need) {
        let candidates = fts_top_k(conn, table, match_expr, limit)?;
        let truncated = candidates.len() == limit;
        for chunk in candidates.chunks(METADATA_CHUNK) {
            let rowids: Vec<i64> = chunk.iter().map(|(rowid, _)| *rowid).collect();
            let metadata = block_metadata(conn, &rowids)?;
            for (rowid, rank) in chunk {
                let Some((node_id, uid, title, live)) = metadata.get(rowid) else {
                    continue;
                };
                if !live || !seen.insert(*node_id) || !accept(*node_id) {
                    continue;
                }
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
        // A fully filtered batch is retried wider; see `collect_title_hits`.
        if !truncated {
            break;
        }
    }
    Ok(())
}

/* -------------------------------------------------------------------------- */
/* Multi-term (note-level AND)                                                */
/* -------------------------------------------------------------------------- */

/// One term's matches, indexed by note id.
struct TermMatches {
    /// Notes whose title matched.
    title: HashSet<i64>,
    /// Notes whose tags matched, with the raw tags JSON (for the snippet).
    tag: HashMap<i64, String>,
    /// Notes with a matching block, and one matching block id (for the
    /// snippet).
    body: HashMap<i64, i64>,
}

/// One qualifying note before its snippet is resolved.
struct NoteHit {
    /// 0 = title, 1 = tag, 2 = body.
    tier: u8,
    node_id: i64,
    /// Node id for title hits, a matching block id for body hits, `None` for
    /// tags.
    row: Option<i64>,
    /// Raw tags JSON for tag-tier hits.
    tag_raw: Option<String>,
}

/// Collect notes that contain **every** term anywhere in the note.
///
/// Each term is queried on its own across titles, tags and bodies; the note
/// sets are intersected in Rust. Iterating live notes (rather than one term's
/// posting list) keeps the intersection exact no matter how the terms rank.
fn collect_multi_term_hits(
    conn: &Connection,
    title_table: &str,
    body_table: &str,
    terms: &[String],
) -> TreeResult<Vec<Candidate>> {
    let tags_attr = tags_attribute_id(conn)?;
    let block_nodes = block_node_pairs(conn)?;
    let mut per_term = Vec::with_capacity(terms.len());
    for term in terms {
        per_term.push(collect_term_matches(
            conn,
            title_table,
            body_table,
            term,
            tags_attr,
            &block_nodes,
        )?);
    }

    let live = live_note_ids(conn)?;
    let mut hits: Vec<NoteHit> = Vec::new();
    for &node_id in &live {
        let mut in_title = false;
        let mut in_tag = false;
        let mut body_row: Option<i64> = None;
        let mut tag_raw: Option<String> = None;
        let mut missing = false;

        for matches in &per_term {
            let title = matches.title.contains(&node_id);
            let tag = matches.tag.get(&node_id);
            let body = matches.body.get(&node_id);
            if !title && tag.is_none() && body.is_none() {
                missing = true;
                break;
            }
            in_title |= title;
            if let Some(raw) = tag {
                in_tag = true;
                if tag_raw.is_none() {
                    tag_raw = Some(raw.clone());
                }
            }
            if body_row.is_none() {
                body_row = body.copied();
            }
        }
        if missing {
            continue;
        }

        let (tier, row) = if in_title {
            (0, Some(node_id))
        } else if in_tag {
            (1, None)
        } else {
            // Not the title or tag tier, so every term matched a block.
            (2, body_row)
        };
        hits.push(NoteHit {
            tier,
            node_id,
            row,
            tag_raw,
        });
    }

    // Multi-term hits are ordered by tier and then note id; BM25 is a
    // single-term tier signal and intersecting several posting lists would
    // cost more than it buys for the mixed-field case.
    hits.sort_by(|a, b| a.tier.cmp(&b.tier).then_with(|| a.node_id.cmp(&b.node_id)));

    // uid/title are left empty on purpose: the caller slices to one page and
    // resolves names with `fill_hit_metadata`, so a large intersection never
    // allocates names it will discard.
    let mut out = Vec::with_capacity(hits.len());
    for hit in hits {
        let matched = match hit.tier {
            0 => MatchKind::Title,
            1 => MatchKind::Tag,
            _ => MatchKind::Body,
        };
        let tag_snippet = match matched {
            MatchKind::Tag => hit.tag_raw.as_deref().map(|raw| tag_snippet(raw, terms)),
            _ => None,
        };
        out.push(Candidate {
            node_id: hit.node_id,
            uid: String::new(),
            title: String::new(),
            matched,
            rank: 0.0,
            rowid: hit.row.unwrap_or(0),
            tag_snippet,
        });
    }
    Ok(out)
}

/// Fill uid/title for the page's candidates (multi-term collected ids only).
fn fill_hit_metadata(conn: &Connection, page: &mut [Candidate]) -> TreeResult<()> {
    if page.is_empty() {
        return Ok(());
    }
    let ids: Vec<i64> = page.iter().map(|candidate| candidate.node_id).collect();
    let metadata = node_metadata(conn, &ids)?;
    for candidate in page.iter_mut() {
        if let Some((uid, title, _)) = metadata.get(&candidate.node_id) {
            candidate.uid = uid.clone();
            candidate.title = title.clone();
        }
    }
    Ok(())
}

/// All matches of one term, split by tier.
///
/// The body tier deliberately does **not** join `blocks` in the FTS query:
/// a random `blocks` probe per matching block dominated the multi-term cost
/// (~60 ms on a 10k note vault). FTS rowids are read bare, then translated
/// through one sequential `blocks` scan shared by every term.
fn collect_term_matches(
    conn: &Connection,
    title_table: &str,
    body_table: &str,
    term: &str,
    tags_attr: Option<i64>,
    block_nodes: &[(i64, i64)],
) -> TreeResult<TermMatches> {
    let match_expr = quote_prefix_term(term);

    let mut title = HashSet::new();
    let sql = format!("SELECT rowid FROM {title_table} WHERE {title_table} MATCH ?1");
    let mut stmt = conn.prepare(&sql)?;
    let rows = stmt.query_map(params![match_expr], |row| row.get::<_, i64>(0))?;
    for row in rows {
        title.insert(row?);
    }

    let mut body = HashMap::new();
    let sql = format!("SELECT rowid FROM {body_table} WHERE {body_table} MATCH ?1");
    let mut stmt = conn.prepare(&sql)?;
    let rows = stmt.query_map(params![match_expr], |row| row.get::<_, i64>(0))?;
    for row in rows {
        let block_id = row?;
        if let Ok(pos) = block_nodes.binary_search_by_key(&block_id, |(id, _)| *id) {
            body.entry(block_nodes[pos].1).or_insert(block_id);
        }
    }

    let mut tag = HashMap::new();
    if let Some(attribute_id) = tags_attr {
        let mut stmt = conn.prepare(
            "SELECT node_id, value FROM node_attr_values \
             WHERE attribute_id = ?1 AND value LIKE ?2 ESCAPE '\\'",
        )?;
        let pattern = format!("%{}%", escape_like(term));
        let rows = stmt.query_map(params![attribute_id, pattern], |row| {
            Ok((row.get::<_, i64>(0)?, row.get::<_, String>(1)?))
        })?;
        for row in rows {
            let (node_id, value) = row?;
            tag.insert(node_id, value);
        }
    }

    Ok(TermMatches { title, tag, body })
}

/// `(block id, node id)` pairs ordered by block id.
///
/// A sorted vector beats a `HashMap` here: building a 30k-entry hash map was
/// the single most expensive step of a multi-term query, while a sequential
/// scan plus binary search stays cheap and needs no hashing.
fn block_node_pairs(conn: &Connection) -> TreeResult<Vec<(i64, i64)>> {
    // No `ORDER BY`: a rowid table scan already comes back in id order on
    // SQLite, and an explicit sort made the scan twice as expensive while
    // changing no rows. Sorting here keeps correctness independent of that.
    let mut stmt = conn.prepare("SELECT id, node_id FROM blocks")?;
    let rows = stmt.query_map([], |row| Ok((row.get::<_, i64>(0)?, row.get::<_, i64>(1)?)))?;
    let mut pairs = rows.collect::<rusqlite::Result<Vec<_>>>()?;
    pairs.sort_unstable_by_key(|(id, _)| *id);
    Ok(pairs)
}

/// Ids of every live note.
fn live_note_ids(conn: &Connection) -> TreeResult<HashSet<i64>> {
    let mut stmt = conn.prepare("SELECT id FROM nodes WHERE deleted = 0 AND type = 'note'")?;
    let rows = stmt.query_map([], |row| row.get::<_, i64>(0))?;
    Ok(rows.collect::<rusqlite::Result<_>>()?)
}

/// A single-term MATCH expression for the prefix index: a quoted prefix.
fn quote_prefix_term(term: &str) -> String {
    format!("\"{}\"*", term.replace('"', "\"\""))
}

/* -------------------------------------------------------------------------- */
/* Snippets                                                                    */
/* -------------------------------------------------------------------------- */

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
    mode: SearchMode,
    page: &mut [Candidate],
) -> TreeResult<()> {
    let mut node_ids = Vec::new();
    let mut block_ids = Vec::new();
    for candidate in page.iter() {
        match candidate.matched {
            MatchKind::Title => node_ids.push(candidate.node_id),
            MatchKind::Body => block_ids.push(candidate.rowid),
            // Tag hits carry their own snippet; attachment hits are pre-rendered
            // from the OCR text by the bridge.
            MatchKind::Tag | MatchKind::Attachment => {}
        }
    }

    let mut snippets = HashMap::new();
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
            snippets.insert((MatchKind::Title, id), make_snippet(&text, terms, mode));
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
            snippets.insert((MatchKind::Body, id), make_snippet(&text, terms, mode));
        }
    }

    for candidate in page.iter_mut() {
        if matches!(candidate.matched, MatchKind::Tag | MatchKind::Attachment) {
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
/// Only a window of [`SNIPPET_LEAD`] characters before the first match and
/// [`SNIPPET_WIDTH`] characters total is flattened and scanned, so a 1 MiB
/// block costs a windowed render instead of a full-text rebuild. Matching
/// spans are merged before rendering. In prefix mode a match covers the whole
/// token, mirroring FTS's token boundaries; in substring and bigram mode it
/// covers the substring that was asked for. Multi-byte characters are never
/// split.
fn make_snippet(text: &str, terms: &[String], mode: SearchMode) -> String {
    if text.trim().is_empty() {
        return String::new();
    }
    let needles: Vec<String> = terms
        .iter()
        .map(|term| term.to_lowercase())
        .filter(|term| !term.is_empty())
        .collect();

    let first = needles
        .iter()
        .filter_map(|needle| first_match(text, needle, mode))
        .min_by_key(|(start, _)| *start);
    let (start, end) = window_bounds(text, first.map(|(start, _)| start));
    let flat = flatten(&text[start..end]);
    if flat.is_empty() {
        return String::new();
    }

    // A window edge that falls strictly *inside* an alphanumeric run cuts that
    // token in half (`searchlight` → `sear`). Such a fragment must never be
    // marked as a whole token: a prefix query would otherwise highlight `sear`
    // as if it were the token. `collect_spans` is told which edges are cut so
    // it can leave the partial token unmarked.
    let cut_left = start > 0
        && text[..start]
            .chars()
            .next_back()
            .is_some_and(char::is_alphanumeric)
        && text[start..].chars().next().is_some_and(char::is_alphanumeric);
    let cut_right = end < text.len()
        && text[..end]
            .chars()
            .next_back()
            .is_some_and(char::is_alphanumeric)
        && text[end..].chars().next().is_some_and(char::is_alphanumeric);

    let mut spans = collect_spans(&flat, &needles, mode, cut_left, cut_right);
    merge_spans(&mut spans);
    render_snippet(&flat, &spans, start > 0, end < text.len())
}

/// Collapse whitespace runs so a snippet derived from a window reads normally.
fn flatten(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// Byte bounds of the snippet window around `first` (or the text start).
fn window_bounds(text: &str, first: Option<usize>) -> (usize, usize) {
    let start = match first {
        Some(pos) if pos > 0 => {
            let mut start = pos;
            for (kept, (idx, _)) in text[..pos].char_indices().rev().enumerate() {
                if kept >= SNIPPET_LEAD {
                    break;
                }
                start = idx;
            }
            start
        }
        _ => 0,
    };

    let mut end = start;
    for (kept, (offset, ch)) in text[start..].char_indices().enumerate() {
        if kept >= SNIPPET_WIDTH {
            break;
        }
        end = start + offset + ch.len_utf8();
    }
    (start, end)
}

/// First occurrence of one term in `text`, as a byte span.
fn first_match(text: &str, needle: &str, mode: SearchMode) -> Option<(usize, usize)> {
    match mode {
        SearchMode::Prefix => first_prefix_span(text, needle),
        // A bigram query is a two-character substring of the source text, so
        // its snippet is marked exactly like a trigram substring query.
        SearchMode::Bigram | SearchMode::Substring => {
            find_ci(text, needle).map(|start| (start, start + needle.len()))
        }
    }
}

/// First token in `text` that starts with `needle`, covering the whole token.
fn first_prefix_span(text: &str, needle: &str) -> Option<(usize, usize)> {
    let mut token_start: Option<usize> = None;
    for (idx, ch) in text.char_indices() {
        if ch.is_alphanumeric() {
            if token_start.is_none() {
                token_start = Some(idx);
            }
        } else if let Some(start) = token_start.take() {
            if starts_with_ci(&text[start..idx], needle) {
                return Some((start, idx));
            }
        }
    }
    if let Some(start) = token_start {
        if starts_with_ci(&text[start..], needle) {
            return Some((start, text.len()));
        }
    }
    None
}

/// Every marked span in `text` for the routed mode.
///
/// `cut_left` / `cut_right` say whether the snippet window sliced a token in
/// half at that edge; in prefix mode the resulting partial token is left
/// unmarked rather than presented as a whole-word hit.
fn collect_spans(
    text: &str,
    needles: &[String],
    mode: SearchMode,
    cut_left: bool,
    cut_right: bool,
) -> Vec<(usize, usize)> {
    let mut spans = Vec::new();
    match mode {
        SearchMode::Prefix => {
            let mut token_start: Option<usize> = None;
            let mut first_token = true;
            for (idx, ch) in text.char_indices() {
                if ch.is_alphanumeric() {
                    if token_start.is_none() {
                        token_start = Some(idx);
                    }
                } else if let Some(start) = token_start.take() {
                    // The leading token is a fragment when the window opened
                    // mid-word; never mark it.
                    let skip = first_token && cut_left;
                    if !skip
                        && needles
                            .iter()
                            .any(|needle| starts_with_ci(&text[start..idx], needle))
                    {
                        spans.push((start, idx));
                    }
                    first_token = false;
                }
                if spans.len() >= MAX_SPANS {
                    return spans;
                }
            }
            if let Some(start) = token_start {
                // The trailing token is still "open" at the window end, so it
                // is a fragment whenever the right edge fell mid-word.
                let skip = (first_token && cut_left) || cut_right;
                if !skip
                    && needles
                        .iter()
                        .any(|needle| starts_with_ci(&text[start..], needle))
                {
                    spans.push((start, text.len()));
                }
            }
        }
        SearchMode::Bigram | SearchMode::Substring => {
            'needles: for needle in needles {
                let mut from = 0;
                while let Some(offset) = find_ci(&text[from..], needle) {
                    let start = from + offset;
                    let end = start + needle.len();
                    spans.push((start, end));
                    if spans.len() >= MAX_SPANS {
                        break 'needles;
                    }
                    from = end;
                }
            }
        }
    }
    spans
}

/// Sort spans and merge overlapping or touching ones.
fn merge_spans(spans: &mut Vec<(usize, usize)>) {
    spans.sort_unstable_by_key(|(start, _)| *start);
    let mut merged: Vec<(usize, usize)> = Vec::with_capacity(spans.len());
    for (start, end) in spans.drain(..) {
        if let Some(last) = merged.last_mut() {
            if start <= last.1 {
                if end > last.1 {
                    last.1 = end;
                }
                continue;
            }
        }
        merged.push((start, end));
    }
    *spans = merged;
}

/// Emit the flattened window with `[` `]` around each span.
///
/// Literal `[`, `]` and `\` in the body are escaped (`\[`, `\]`, `\\`) so only
/// the marker delimiters added here are unescaped. The frontend parser treats a
/// backslash before `\`, `[` or `]` as an escape, so a body containing
/// `array[0]` (or a literal `\[`, or a control character) can never be mistaken
/// for a highlight, and the matched text is not swallowed.
fn render_snippet(text: &str, spans: &[(usize, usize)], leading: bool, trailing: bool) -> String {
    let mut out = String::new();
    if leading {
        out.push(SNIPPET_ELLIPSIS);
    }
    let mut cursor = 0;
    for &(start, end) in spans {
        if start < cursor || end > text.len() || start > end {
            continue;
        }
        out.push_str(&escape_snippet_text(&text[cursor..start]));
        out.push(SNIPPET_OPEN);
        out.push_str(&escape_snippet_text(&text[start..end]));
        out.push(SNIPPET_CLOSE);
        cursor = end;
    }
    out.push_str(&escape_snippet_text(&text[cursor..]));
    if trailing {
        out.push(SNIPPET_ELLIPSIS);
    }
    out
}

/// Escape the characters that carry meaning in a marked snippet: `\`, `[` and
/// `]`. Every other character (including control characters such as `\u{1}`) is
/// left untouched, so the escaping stays unambiguous and cheap.
fn escape_snippet_text(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for ch in text.chars() {
        if matches!(ch, '\\' | '[' | ']') {
            out.push('\\');
        }
        out.push(ch);
    }
    out
}

/// Whether `token` begins with `needle`, case-insensitively.
fn starts_with_ci(token: &str, needle: &str) -> bool {
    if needle.is_empty() {
        return true;
    }
    if needle.is_ascii() {
        token.len() >= needle.len()
            && token.as_bytes()[..needle.len()].eq_ignore_ascii_case(needle.as_bytes())
    } else {
        token.starts_with(needle) || token.to_lowercase().starts_with(needle)
    }
}

/// Case-insensitive `find`, without lowercasing a whole large string.
///
/// ASCII needles use a byte-wise scan (UTF-8 multi-byte sequences never match
/// ASCII bytes). Non-ASCII needles first try an exact match, which is what CJK
/// needs, then fall back to a lowercased copy only when it preserves offsets.
fn find_ci(haystack: &str, needle: &str) -> Option<usize> {
    if needle.is_empty() {
        return None;
    }
    if needle.is_ascii() {
        let bytes = needle.as_bytes();
        return haystack
            .as_bytes()
            .windows(bytes.len())
            .position(|window| window.eq_ignore_ascii_case(bytes));
    }
    if let Some(pos) = haystack.find(needle) {
        return Some(pos);
    }
    let lowered = haystack.to_lowercase();
    if lowered.len() == haystack.len() {
        lowered.find(needle)
    } else {
        None
    }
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
        let snippet = make_snippet(
            "leading words then the extraordinary marker",
            &terms(&["extraordinary"]),
            SearchMode::Substring,
        );
        assert_eq!(snippet, "leading words then the [extraordinary] marker");
    }

    #[test]
    fn snippet_is_case_insensitive() {
        let snippet = make_snippet(
            "The Quick Brown Fox",
            &terms(&["quick"]),
            SearchMode::Substring,
        );
        assert_eq!(snippet, "The [Quick] Brown Fox");
    }

    #[test]
    fn snippet_without_a_match_starts_at_the_text() {
        let snippet = make_snippet(
            "nothing to see here",
            &terms(&["absent"]),
            SearchMode::Substring,
        );
        assert_eq!(snippet, "nothing to see here");
    }

    #[test]
    fn snippet_never_splits_multibyte_characters() {
        let text = "前面的内容 中文搜索引擎 后面的内容";
        let snippet = make_snippet(text, &terms(&["搜索引擎"]), SearchMode::Substring);
        assert!(snippet.contains("[搜索引擎]"), "snippet was {snippet:?}");
        assert!(std::str::from_utf8(snippet.as_bytes()).is_ok());
    }

    #[test]
    fn snippet_uses_a_byte_fallback_when_lowercasing_changes_length() {
        // `İ` (U+0130) lowercases to two code points, so the lowercased copy is
        // longer than the source; offsets must come from the source instead.
        let text = "İstanbul marker";
        let snippet = make_snippet(text, &terms(&["marker"]), SearchMode::Substring);
        assert!(snippet.contains("[marker]"), "snippet was {snippet:?}");
    }

    #[test]
    fn long_text_is_windowed_with_ellipses() {
        let text = format!("{} needle {}", "prefix ".repeat(60), "suffix ".repeat(60));
        let snippet = make_snippet(&text, &terms(&["needle"]), SearchMode::Substring);
        assert!(
            snippet.starts_with(SNIPPET_ELLIPSIS),
            "snippet was {snippet:?}"
        );
        assert!(
            snippet.ends_with(SNIPPET_ELLIPSIS),
            "snippet was {snippet:?}"
        );
        assert!(snippet.contains("[needle]"));
        assert!(snippet.chars().count() <= SNIPPET_WIDTH + 8);
    }

    #[test]
    fn prefix_matches_mark_the_whole_token() {
        let snippet = make_snippet(
            "please use the search engine",
            &terms(&["se"]),
            SearchMode::Prefix,
        );
        assert_eq!(snippet, "please use the [search] engine");
    }

    #[test]
    fn a_token_cut_by_the_window_edge_is_not_marked() {
        // The window is 160 chars wide starting at the first match. Here the
        // first token (`se`) sits at the very start, and `searchlight` is placed
        // so the window's right edge falls inside it, leaving the fragment
        // `search`. That fragment must not be marked as if it were a whole
        // token (the old behaviour highlighted `[search`).
        let text = format!("se {} searchlight tail", "x".repeat(150));
        let snippet = make_snippet(&text, &terms(&["se"]), SearchMode::Prefix);
        assert!(snippet.contains("[se]"), "snippet was {snippet:?}");
        assert!(
            !snippet.contains("[search"),
            "a truncated token was marked: {snippet:?}"
        );
        assert!(
            snippet.ends_with(SNIPPET_ELLIPSIS),
            "snippet should be right-truncated: {snippet:?}"
        );
    }

    #[test]
    fn collect_spans_skips_tokens_cut_by_the_window_edges() {
        // Full token, no cut: a prefix query marks the whole first token.
        assert_eq!(
            collect_spans("needle tail", &terms(&["needle"]), SearchMode::Prefix, false, false),
            vec![(0, 6)]
        );
        // Window opened mid-word: the first token is a fragment, left unmarked.
        assert!(collect_spans(
            "needle tail",
            &terms(&["needle"]),
            SearchMode::Prefix,
            true,
            false
        )
        .is_empty());
        // Window closed mid-word: the trailing open token is a fragment, left
        // unmarked (`searchlight` cut to `search`).
        assert_eq!(
            collect_spans("lead search", &terms(&["se"]), SearchMode::Prefix, false, false),
            vec![(5, 11)]
        );
        assert!(collect_spans(
            "lead search",
            &terms(&["se"]),
            SearchMode::Prefix,
            false,
            true
        )
        .is_empty());
    }

    #[test]
    fn overlapping_spans_are_merged_into_one_marker() {
        // `a AND b` tokenises to three terms; `a` and `AND` both cover `and`,
        // and the old implementation emitted the text twice.
        let snippet = make_snippet(
            "C++ and a.b",
            &terms(&["a", "AND", "b"]),
            SearchMode::Prefix,
        );
        assert_eq!(snippet, "C++ [and] [a].[b]");
    }

    #[test]
    fn touching_spans_are_merged() {
        let mut spans = vec![(0, 2), (2, 4), (6, 8)];
        merge_spans(&mut spans);
        assert_eq!(spans, vec![(0, 4), (6, 8)]);
    }

    #[test]
    fn literal_brackets_in_the_body_are_escaped_not_treated_as_markers() {
        let snippet = make_snippet("the array[0] value", &terms(&["array"]), SearchMode::Prefix);
        assert_eq!(snippet, r"the [array]\[0\] value");
        assert!(
            !snippet.contains("array[0]"),
            "literal brackets leaked unescaped: {snippet:?}"
        );
    }

    #[test]
    fn escape_snippet_text_escapes_only_marker_characters() {
        // Only `\`, `[` and `]` are escaped; everything else (including a
        // control character like U+0001) passes through untouched, so the
        // marker decoding can never be fooled by body content.
        assert_eq!(escape_snippet_text("array[0] \\ ok"), r"array\[0\] \\ ok");
        assert_eq!(escape_snippet_text("普通文字"), "普通文字");
        assert_eq!(escape_snippet_text("a\u{1}b"), "a\u{1}b");
    }

    #[test]
    fn like_wildcards_are_escaped() {
        assert_eq!(escape_like("100%_done"), r"100\%\_done");
        assert_eq!(escape_like("plain"), "plain");
    }
}
