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

use std::borrow::Cow;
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
/// Upper bound on match spans scanned across one cleaned block when splitting
/// it into target windows (several windows' worth, so a densely repeated term
/// still stays bounded).
const MAX_TARGET_SCAN_SPANS: usize = 4096;
/// Upper bound on matching blocks returned as targets for one body hit, so a
/// pathological note stays bounded.
pub const MAX_TARGETS: usize = 8;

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

/// Result ordering for [`search_with_options`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SearchSort {
    /// Tier order (title → tag → body → attachment), BM25 inside each tier.
    /// The default.
    Relevance,
    /// Newest `updated_at` first, ties broken by larger node id.
    Updated,
    /// Newest `created_at` first, ties broken by larger node id.
    Created,
}

impl SearchSort {
    /// Stable wire spelling (`relevance` / `updated` / `created`).
    pub fn as_str(self) -> &'static str {
        match self {
            SearchSort::Relevance => "relevance",
            SearchSort::Updated => "updated",
            SearchSort::Created => "created",
        }
    }

    /// Parse a wire sort name; blank falls back to [`SearchSort::Relevance`].
    pub fn parse(raw: &str) -> TreeResult<Self> {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            return Ok(SearchSort::Relevance);
        }
        match trimmed.to_ascii_lowercase().as_str() {
            "relevance" => Ok(SearchSort::Relevance),
            "updated" => Ok(SearchSort::Updated),
            "created" => Ok(SearchSort::Created),
            _ => Err(TreeError::Invalid(format!(
                "unknown search sort `{raw}` (expected relevance, updated or created)"
            ))),
        }
    }
}

/// Which tiers may produce hits for a query.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct SearchFields {
    pub title: bool,
    pub body: bool,
    pub tag: bool,
    pub attachment: bool,
}

impl SearchFields {
    /// Every tier enabled (the default).
    pub fn all() -> Self {
        Self {
            title: true,
            body: true,
            tag: true,
            attachment: true,
        }
    }

    /// Parse the wire field list: `None` or an empty list means every field is
    /// enabled; otherwise only the listed tiers (`title` / `body` / `tag` /
    /// `attachment`) may produce hits. An unknown name is invalid input.
    pub fn from_option(raw: Option<&[String]>) -> TreeResult<Self> {
        let Some(list) = raw else {
            return Ok(SearchFields::all());
        };
        if list.is_empty() {
            return Ok(SearchFields::all());
        }
        let mut fields = SearchFields {
            title: false,
            body: false,
            tag: false,
            attachment: false,
        };
        for item in list {
            match item.trim().to_ascii_lowercase().as_str() {
                "title" => fields.title = true,
                "body" => fields.body = true,
                "tag" => fields.tag = true,
                "attachment" => fields.attachment = true,
                other => {
                    return Err(TreeError::Invalid(format!(
                        "unknown search field `{other}` (expected title, body, tag or attachment)"
                    )))
                }
            }
        }
        Ok(fields)
    }
}

/// Extra options for [`search_with_options`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct SearchOptions {
    pub sort: SearchSort,
    pub fields: SearchFields,
}

impl Default for SearchOptions {
    fn default() -> Self {
        Self {
            sort: SearchSort::Relevance,
            fields: SearchFields::all(),
        }
    }
}

impl SearchOptions {
    /// Parse the wire options from the command layer: `sort` is the optional
    /// sort name, `fields` the optional allowed-tier list.
    pub fn parse(sort: Option<&str>, fields: Option<&[String]>) -> TreeResult<Self> {
        Ok(Self {
            sort: match sort {
                None => SearchSort::Relevance,
                Some(raw) => SearchSort::parse(raw)?,
            },
            fields: SearchFields::from_option(fields)?,
        })
    }
}

/// One match inside a note: a snippet around the matched span.
///
/// A body hit can carry several targets (every matching block, in document
/// order); title, tag and attachment hits carry a single target.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SearchTarget {
    /// Snippet around the matched span, with `[` `]` markers around hits and
    /// literal `[`/`]`/`\` escaped as `\[`/`\]`/`\\`.
    pub snippet: String,
    /// Zero-based index of the highlighted span inside `snippet` that this
    /// target is anchored to, counting the rendered `[...]` spans in order.
    /// A window's leading context can contain other matches before the anchor,
    /// so this is where a caller must jump to open this target. Title / tag /
    /// attachment targets always use `0`.
    pub anchor: usize,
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
    /// Snippet around the first matched span: the first entry of `targets`
    /// (empty when there is no target). Kept for callers that only need one
    /// line per note.
    pub snippet: String,
    /// Every matched target in the note: one per matching block in document
    /// order for body hits (at most [`MAX_TARGETS`]), a single entry for
    /// title / tag / attachment hits.
    pub targets: Vec<SearchTarget>,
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

/// One resolved target inside a [`Candidate`]: its snippet and anchor index.
#[derive(Debug, Clone, PartialEq)]
struct CandidateTarget {
    snippet: String,
    anchor: usize,
}

impl CandidateTarget {
    /// A single-target hit (tag / attachment / filter-only): anchor `0`.
    fn single(snippet: String) -> Self {
        Self { snippet, anchor: 0 }
    }
}

/// An internal hit before its snippets are resolved.
#[derive(Debug, Clone)]
struct Candidate {
    node_id: i64,
    uid: String,
    title: String,
    matched: MatchKind,
    rank: f64,
    /// Resolved snippet targets. Tag, attachment and filter-only hits carry
    /// their single pre-rendered snippet from construction; title and body
    /// hits are filled after the page is sliced.
    targets: Vec<CandidateTarget>,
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
    search_with_options(conn, query, limit, cursor, &SearchOptions::default())
}

/// Search notes for `query` with explicit ordering and matched-field options.
///
/// A blank query yields an empty page. `cursor` is the `next_cursor` of the
/// previous page; a malformed cursor is rejected as invalid input.
pub fn search_with_options(
    conn: &Connection,
    query: &str,
    limit: u32,
    cursor: Option<&str>,
    options: &SearchOptions,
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
    let fields = options.fields;

    // A candidate is kept only when it survives every structured constraint.
    // This predicate is threaded into the single-term collection loop so the
    // engine over-fetches *and filters* together, instead of collecting a fixed
    // candidate window and pruning it afterwards (which could silently return
    // fewer than a page while reporting `has_more = false`).
    let accept = |id: i64| {
        !deny.contains(&id) && allow.as_ref().map_or(true, |set| set.contains(&id))
    };

    let routed = route_terms(&parsed.terms);
    // When ordering by time, every accepted candidate is needed (not just the
    // first `need` in tier order) so the full result set can be sorted before
    // slicing the requested page. Collection widens up to the same depth
    // ceiling as a deep relevance page (`OVERFETCH_MAX`).
    let time_sorted = options.sort != SearchSort::Relevance;

    let (mode, terms, mut collected, multi_term): (SearchMode, Vec<String>, Vec<Candidate>, bool) =
        match routed {
            Some(routed) => {
                let (title_table, body_table) = tables(routed.mode);
                // Keep one hit past the page so `has_more` can be reported
                // truthfully; the collection loop widens its FTS window until
                // it has gathered this many *accepted* candidates or exhausts
                // the tier at `OVERFETCH_MAX`.
                let need = if time_sorted {
                    OVERFETCH_MAX
                } else {
                    offset.saturating_add(limit as usize).saturating_add(1)
                };
                let multi_term = routed.terms.len() > 1;
                let collected = if multi_term {
                    // Multi-term queries are AND over the whole note, not over one field.
                    collect_multi_term_hits(
                        conn,
                        title_table,
                        body_table,
                        &routed.terms,
                        &fields,
                    )?
                } else {
                    collect_single_term_hits(
                        conn,
                        title_table,
                        body_table,
                        &routed,
                        need,
                        &accept,
                        &fields,
                    )?
                };
                (routed.mode, routed.terms, collected, multi_term)
            }
            None => {
                // Filter-only query (`tag:工作` with no free text): browse the
                // notes the structured filters allow. Field selection does not
                // apply to filter-only queries.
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
    // matched by title/tag/body keeps that earlier tier. Best-effort like
    // before, and skipped entirely when the attachment tier is disabled.
    #[cfg(feature = "ocr")]
    if !terms.is_empty() && fields.attachment {
        // Ask for enough bridge hits to fill this page even after de-duplicating
        // notes that already matched above (one hit per note at most).
        let bridge_limit = if time_sorted {
            MAX_CURSOR + MAX_LIMIT as usize
        } else {
            offset
                .saturating_add(limit as usize)
                .saturating_add(1)
                .min(MAX_CURSOR + MAX_LIMIT as usize)
        };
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
                    targets: vec![CandidateTarget::single(hit.snippet)],
                });
            }
        }
    }

    // Time orderings re-sort the whole accepted candidate set before slicing
    // the page; relevance keeps the collected tier/BM25 order.
    if time_sorted {
        sort_candidates_by_time(conn, &mut collected, options.sort)?;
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
    // search needs to render snippets. A body hit whose matches all lived in
    // stripped code (fenced blocks or `code` blocks) ends up with no target and
    // is dropped from the page.
    if !terms.is_empty() {
        fill_snippets(conn, &terms, mode, &mut page)?;
        page.retain(|candidate| !candidate.targets.is_empty());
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
            targets: vec![CandidateTarget::single(tag_snippet.clone())],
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
///
/// `fields` gates which tiers may produce hits at all: a disabled tier is not
/// queried (and a note that matched there can still be returned by a later,
/// enabled tier). The earliest tier that actually produced a hit is recorded in
/// `matched`, exactly like before.
fn collect_single_term_hits(
    conn: &Connection,
    title_table: &str,
    body_table: &str,
    routed: &RoutedQuery,
    need: usize,
    accept: &dyn Fn(i64) -> bool,
    fields: &SearchFields,
) -> TreeResult<Vec<Candidate>> {
    let mut collected: Vec<Candidate> = Vec::with_capacity(need.min(OVERFETCH_MAX));
    let mut seen: HashSet<i64> = HashSet::new();

    if fields.title {
        collect_title_hits(
            conn,
            title_table,
            &routed.match_expr,
            need,
            &mut seen,
            &mut collected,
            accept,
        )?;
    }
    if fields.tag && collected.len() < need {
        collect_tag_hits(conn, &routed.terms, need, &mut seen, &mut collected, accept)?;
    }
    if fields.body && collected.len() < need {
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
        let snippet = candidate
            .targets
            .first()
            .map(|target| target.snippet.clone())
            .unwrap_or_default();
        SearchHit {
            node_id: candidate.node_id,
            uid: candidate.uid,
            title: candidate.title,
            matched: candidate.matched,
            snippet,
            targets: candidate
                .targets
                .into_iter()
                .map(|target| SearchTarget {
                    snippet: target.snippet,
                    anchor: target.anchor,
                })
                .collect(),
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
                    targets: Vec::new(),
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
            targets: vec![CandidateTarget::single(tag_snippet(&tags, terms))],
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
                    targets: Vec::new(),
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
    /// Notes with at least one matching block. Target blocks are resolved
    /// later from the note's blocks in document order.
    body: HashSet<i64>,
}

/// One qualifying note before its snippets are resolved.
struct NoteHit {
    /// 0 = title, 1 = tag, 2 = body.
    tier: u8,
    node_id: i64,
    /// Raw tags JSON for tag-tier hits.
    tag_raw: Option<String>,
}

/// Collect notes that contain **every** term anywhere in the note.
///
/// Each term is queried on its own across titles, tags and bodies; the note
/// sets are intersected in Rust. Iterating live notes (rather than one term's
/// posting list) keeps the intersection exact no matter how the terms rank.
///
/// `fields` gates which tiers may satisfy a term: a term that only occurs in a
/// disabled tier does not count, so the note is not returned. Among the enabled
/// tiers that matched, the earliest one (title → tag → body) becomes `matched`.
fn collect_multi_term_hits(
    conn: &Connection,
    title_table: &str,
    body_table: &str,
    terms: &[String],
    fields: &SearchFields,
) -> TreeResult<Vec<Candidate>> {
    let tags_attr = if fields.tag {
        tags_attribute_id(conn)?
    } else {
        None
    };
    let block_nodes = if fields.body {
        block_node_pairs(conn)?
    } else {
        Vec::new()
    };
    let mut per_term = Vec::with_capacity(terms.len());
    for term in terms {
        per_term.push(collect_term_matches(
            conn,
            title_table,
            body_table,
            term,
            tags_attr,
            &block_nodes,
            fields,
        )?);
    }

    let live = live_note_ids(conn)?;
    let mut hits: Vec<NoteHit> = Vec::new();
    for &node_id in &live {
        let mut in_title = false;
        let mut in_tag = false;
        let mut in_body = false;
        let mut tag_raw: Option<String> = None;
        let mut missing = false;

        for matches in &per_term {
            let title = fields.title && matches.title.contains(&node_id);
            let tag = if fields.tag { matches.tag.get(&node_id) } else { None };
            let body = fields.body && matches.body.contains(&node_id);
            if !title && tag.is_none() && !body {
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
            in_body |= body;
        }
        if missing {
            continue;
        }

        let tier = if in_title {
            0
        } else if in_tag {
            1
        } else if in_body {
            // Not the title or tag tier, so every term matched a block.
            2
        } else {
            continue;
        };
        hits.push(NoteHit {
            tier,
            node_id,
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
            targets: tag_snippet
                .into_iter()
                .map(CandidateTarget::single)
                .collect(),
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

/// Re-order the whole accepted candidate set by note timestamp: newest first,
/// ties broken by larger node id. `sort` must be `Updated` or `Created`; other
/// values leave the order untouched.
///
/// Timestamps come from `nodes` in one batched read per chunk (the ISO strings
/// in one vault share the same shape, so plain string comparison orders them).
/// Candidates whose node row is missing keep an empty timestamp and sort last.
fn sort_candidates_by_time(
    conn: &Connection,
    candidates: &mut Vec<Candidate>,
    sort: SearchSort,
) -> TreeResult<()> {
    let column = match sort {
        SearchSort::Updated => "updated_at",
        SearchSort::Created => "created_at",
        SearchSort::Relevance => return Ok(()),
    };
    if candidates.len() < 2 {
        return Ok(());
    }
    let mut ids: Vec<i64> = candidates.iter().map(|candidate| candidate.node_id).collect();
    ids.sort_unstable();
    ids.dedup();
    let mut timestamps: HashMap<i64, String> = HashMap::with_capacity(ids.len());
    for chunk in ids.chunks(METADATA_CHUNK) {
        let sql = format!(
            "SELECT id, {column} FROM nodes WHERE id IN ({})",
            placeholders(chunk.len())
        );
        let mut stmt = conn.prepare(&sql)?;
        let mut rows = stmt.query(params_from_iter(chunk.iter()))?;
        while let Some(row) = rows.next()? {
            let id: i64 = row.get(0)?;
            let stamp: String = row.get(1)?;
            timestamps.insert(id, stamp);
        }
    }
    // `sort_by` is stable: candidates with equal timestamps keep their
    // relative order only until the node-id tie-break below decides.
    candidates.sort_by(|a, b| {
        let a_stamp = timestamps.get(&a.node_id).map(String::as_str).unwrap_or("");
        let b_stamp = timestamps.get(&b.node_id).map(String::as_str).unwrap_or("");
        b_stamp
            .cmp(a_stamp)
            .then_with(|| b.node_id.cmp(&a.node_id))
    });
    Ok(())
}

/// All matches of one term, split by tier. Tiers disabled in `fields` are not
/// queried at all (their sets stay empty).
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
    fields: &SearchFields,
) -> TreeResult<TermMatches> {
    let match_expr = quote_prefix_term(term);

    let mut title = HashSet::new();
    if fields.title {
        let sql = format!("SELECT rowid FROM {title_table} WHERE {title_table} MATCH ?1");
        let mut stmt = conn.prepare(&sql)?;
        let rows = stmt.query_map(params![match_expr], |row| row.get::<_, i64>(0))?;
        for row in rows {
            title.insert(row?);
        }
    }

    let mut body = HashSet::new();
    if fields.body {
        let sql = format!("SELECT rowid FROM {body_table} WHERE {body_table} MATCH ?1");
        let mut stmt = conn.prepare(&sql)?;
        let rows = stmt.query_map(params![match_expr], |row| row.get::<_, i64>(0))?;
        for row in rows {
            let block_id = row?;
            if let Ok(pos) = block_nodes.binary_search_by_key(&block_id, |(id, _)| *id) {
                body.insert(block_nodes[pos].1);
            }
        }
    }

    let mut tag = HashMap::new();
    if fields.tag {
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

/// Resolve snippet targets for the final page only.
///
/// Tag and attachment hits already carry their single snippet. Title hits fetch
/// the node title and render one snippet. Body hits read every block of the
/// note in document order; each non-code block is cleaned (fenced code and
/// Markdown noise removed) and then split into targets around every match span
/// in its cleaned text — so a single block holding a whole Markdown note (the
/// editor autosaves a note as one paragraph block) still yields several
/// targets, in document order and deduplicated by window, up to
/// [`MAX_TARGETS`] per note. FTS5's own `snippet()` is not used on purpose:
/// combined with a rowid filter it rescans the query's whole posting list once
/// per call, which cost ~50 ms for a 50-row page on a 10k note vault.
/// Rendering in Rust is O(page).
fn fill_snippets(
    conn: &Connection,
    terms: &[String],
    mode: SearchMode,
    page: &mut [Candidate],
) -> TreeResult<()> {
    let mut title_nodes = Vec::new();
    let mut body_nodes = Vec::new();
    for candidate in page.iter() {
        match candidate.matched {
            MatchKind::Title => title_nodes.push(candidate.node_id),
            MatchKind::Body => body_nodes.push(candidate.node_id),
            // Tag hits carry their own snippet; attachment hits are pre-rendered
            // from the OCR text by the bridge.
            MatchKind::Tag | MatchKind::Attachment => {}
        }
    }

    let mut title_snippets: HashMap<i64, String> = HashMap::new();
    for chunk in title_nodes.chunks(METADATA_CHUNK) {
        let sql = format!(
            "SELECT id, title FROM nodes WHERE id IN ({})",
            placeholders(chunk.len())
        );
        let mut stmt = conn.prepare(&sql)?;
        let mut rows = stmt.query(params_from_iter(chunk.iter()))?;
        while let Some(row) = rows.next()? {
            let id: i64 = row.get(0)?;
            let text: String = row.get(1)?;
            title_snippets.insert(id, make_snippet(&text, terms, mode));
        }
    }

    // Body hits: every block of each note, in document order (top-level blocks
    // first by `sort, id`, then their children — the `blocks_for_node` order).
    // Code blocks are skipped; Markdown/fenced source is stripped before
    // matching so snippets never show raw code or fence lines. Each cleaned
    // block contributes one target per match span, up to the note's remaining
    // budget.
    let mut body_targets: HashMap<i64, Vec<CandidateTarget>> = HashMap::new();
    for chunk in body_nodes.chunks(METADATA_CHUNK) {
        let sql = format!(
            "SELECT node_id, type, content FROM blocks WHERE node_id IN ({}) \
             ORDER BY node_id, parent_block_id, sort, id",
            placeholders(chunk.len())
        );
        let mut stmt = conn.prepare(&sql)?;
        let mut rows = stmt.query(params_from_iter(chunk.iter()))?;
        let targets = &mut body_targets;
        while let Some(row) = rows.next()? {
            let node_id: i64 = row.get(0)?;
            let block_type: String = row.get(1)?;
            if is_code_block_type(&block_type) {
                continue;
            }
            let entry = targets.entry(node_id).or_default();
            let remaining = MAX_TARGETS.saturating_sub(entry.len());
            if remaining == 0 {
                continue;
            }
            let content: String = row.get(2)?;
            let cleaned = clean_block_text(&content);
            let block_targets = target_snippets(&cleaned, terms, mode, remaining);
            entry.extend(block_targets);
        }
    }

    for candidate in page.iter_mut() {
        match candidate.matched {
            MatchKind::Title => {
                if let Some(snippet) = title_snippets.get(&candidate.node_id) {
                    candidate.targets = vec![CandidateTarget::single(snippet.clone())];
                }
            }
            MatchKind::Body => {
                if let Some(targets) = body_targets.get(&candidate.node_id) {
                    candidate.targets = targets.clone();
                }
            }
            MatchKind::Tag | MatchKind::Attachment => {}
        }
    }
    Ok(())
}

/// Block kinds that store source code and must never be shown in a snippet.
fn is_code_block_type(block_type: &str) -> bool {
    matches!(block_type, "code" | "code_block")
}

/// Lower-cased needles used for highlighting and match detection.
fn snippet_needles(terms: &[String]) -> Vec<String> {
    terms
        .iter()
        .map(|term| term.to_lowercase())
        .filter(|term| !term.is_empty())
        .collect()
}

/// Earliest term match in `text`, as a byte span.
fn first_needle_match(text: &str, needles: &[String], mode: SearchMode) -> Option<(usize, usize)> {
    needles
        .iter()
        .filter_map(|needle| first_match(text, needle, mode))
        .min_by_key(|(start, _)| *start)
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
    let needles = snippet_needles(terms);
    let first = first_needle_match(text, &needles, mode);
    render_snippet_window(text, &needles, mode, first).snippet
}

/// Snippets for one cleaned body block: one target window per match span, in
/// document order.
///
/// Each cleaned block (a block can hold a whole Markdown note — the editor
/// autosaves a note as a single paragraph block) is scanned for every match
/// span of the current mode; every span anchors one snippet window (same
/// [`SNIPPET_LEAD`] / [`SNIPPET_WIDTH`] window and span highlighting as
/// [`make_snippet`]). Each target also records its `anchor`: the index, among
/// the highlighted spans rendered into that snippet, of the span that is this
/// target's own match (a window's leading context can hold earlier matches, so
/// the anchor is not always the first or last highlight). Anchors that land on
/// the same window within the same line are the same visual snippet and
/// collapse to the first one; anchors on different lines (different paragraphs)
/// stay distinct targets even when a short text makes their windows coincide.
/// At most `max_targets` targets are returned. A block whose cleaned text has
/// no match span (its only matches were inside stripped code) yields nothing.
fn target_snippets(
    text: &str,
    terms: &[String],
    mode: SearchMode,
    max_targets: usize,
) -> Vec<CandidateTarget> {
    if max_targets == 0 || text.trim().is_empty() {
        return Vec::new();
    }
    let needles = snippet_needles(terms);
    let mut spans = collect_spans_limited(
        text,
        &needles,
        mode,
        false,
        false,
        MAX_TARGET_SCAN_SPANS,
    );
    merge_spans(&mut spans);
    if spans.is_empty() {
        return Vec::new();
    }

    let mut out: Vec<CandidateTarget> = Vec::new();
    // (window start, window end, line index) of accepted targets.
    let mut seen: HashSet<(usize, usize, usize)> = HashSet::new();
    let mut line = 0usize;
    let mut counted_to = 0usize;
    for (anchor_start, anchor_end) in spans {
        // Spans are sorted by start, so newlines only need to be counted
        // forward from the previous anchor.
        line += text[counted_to..anchor_start]
            .bytes()
            .filter(|byte| *byte == b'\n')
            .count();
        counted_to = anchor_start;
        let (start, end) = window_bounds(text, Some(anchor_start));
        if !seen.insert((start, end, line)) {
            continue;
        }
        let rendered =
            render_snippet_window(text, &needles, mode, Some((anchor_start, anchor_end)));
        if rendered.snippet.is_empty() {
            continue;
        }
        out.push(CandidateTarget {
            snippet: rendered.snippet,
            anchor: rendered.anchor,
        });
        if out.len() >= max_targets {
            break;
        }
    }
    out
}

/// A rendered window snippet together with the anchor index of its match.
struct RenderedSnippet {
    snippet: String,
    /// Zero-based index, among the `[...]` highlights in `snippet`, of the
    /// span anchored by `first` (0 when there is no anchor or it was clipped).
    anchor: usize,
}

/// Render the flattened window around `first` with marked spans, and report
/// which highlighted span corresponds to the anchor `first`.
///
/// The anchor index is found in the flattened window: `flatten` collapses
/// whitespace runs and trims the edges, so the anchor's original byte offset
/// is translated with [`flattened_len`] first and then matched against the
/// merged spans that were actually marked (tokens cut at a window edge by the
/// prefix rule are never marked, so they are never counted).
fn render_snippet_window(
    text: &str,
    needles: &[String],
    mode: SearchMode,
    first: Option<(usize, usize)>,
) -> RenderedSnippet {
    let (start, end) = window_bounds(text, first.map(|(start, _)| start));
    let window = &text[start..end];
    let flat = flatten(window);
    if flat.is_empty() {
        return RenderedSnippet {
            snippet: String::new(),
            anchor: 0,
        };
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

    let mut spans = collect_spans(&flat, needles, mode, cut_left, cut_right);
    merge_spans(&mut spans);
    let anchor = match first {
        Some((anchor_start, _)) if anchor_start >= start && anchor_start < end => {
            let flat_anchor = flattened_offset(window, anchor_start - start);
            spans
                .iter()
                .position(|&(span_start, span_end)| {
                    span_start <= flat_anchor && flat_anchor < span_end
                })
                .unwrap_or(0)
        }
        _ => 0,
    };
    let snippet = render_snippet(&flat, &spans, start > 0, end < text.len());
    RenderedSnippet { snippet, anchor }
}

/* -------------------------------------------------------------------------- */
/* Readable text cleaning                                                      */
/* -------------------------------------------------------------------------- */

/// Bytes that only appear once a block carries Markdown source; a block
/// without any of them is returned borrowed without copying.
fn needs_cleanup(text: &str) -> bool {
    text.bytes().any(|b| {
        matches!(
            b,
            b'`' | b'*' | b'_' | b'[' | b'!' | b'>' | b'~' | b'#' | b'\\'
        )
    })
}

/// A readable plain-text view of a stored block's content for snippets.
///
/// Fenced code blocks (``` / ~~~, CommonMark fence rules) are dropped together
/// with their content, and light Markdown noise — heading `#`, leading `>`,
/// list and task markers, emphasis markers, inline backticks, `[text](url)`
/// and `![alt](url)` links, `[[wiki]]` links — is reduced to plain text. Plain
/// prose (including literal brackets such as `array[0]`) is returned
/// unchanged, borrowed.
fn clean_block_text(text: &str) -> Cow<'_, str> {
    if !needs_cleanup(text) {
        return Cow::Borrowed(text);
    }
    let mut out = String::with_capacity(text.len());
    let mut fence: Option<(u8, usize)> = None;
    for raw_line in text.split('\n') {
        let line = raw_line.strip_suffix('\r').unwrap_or(raw_line);
        // A fence inside a blockquote still opens/closes the quoted block.
        let probe = strip_quote_prefix(line).trim_start();
        if let Some((ch, len)) = fence {
            if is_fence_close(probe, ch, len) {
                fence = None;
            }
            continue;
        }
        if let Some((ch, len)) = fence_open(probe) {
            fence = Some((ch, len));
            continue;
        }
        let body = strip_block_prefix(line);
        let cleaned = strip_emphasis(&strip_links(&strip_code_spans(body)));
        let cleaned = cleaned.trim_end();
        if cleaned.trim().is_empty() {
            continue;
        }
        if !out.is_empty() {
            out.push('\n');
        }
        out.push_str(cleaned.trim_start());
    }
    Cow::Owned(out)
}

/// Opening fence: three or more backticks or tildes (a backtick fence's info
/// string may not itself contain a backtick).
fn fence_open(trimmed: &str) -> Option<(u8, usize)> {
    let bytes = trimmed.as_bytes();
    let ch = bytes.first().copied()?;
    if ch != b'`' && ch != b'~' {
        return None;
    }
    let len = bytes.iter().take_while(|&&b| b == ch).count();
    if len < 3 {
        return None;
    }
    if ch == b'`' && trimmed[len..].contains('`') {
        return None;
    }
    Some((ch, len))
}

/// Closing fence: at least as many of the same character, then nothing but
/// whitespace.
fn is_fence_close(trimmed: &str, ch: u8, len: usize) -> bool {
    let bytes = trimmed.as_bytes();
    let run = bytes.iter().take_while(|&&b| b == ch).count();
    run >= len && bytes[run..].iter().all(|b| *b == b' ' || *b == b'\t')
}

/// Strip leading blockquote `> ` markers only.
fn strip_quote_prefix(line: &str) -> &str {
    let mut rest = line.trim_start();
    while let Some(next) = rest.strip_prefix('>') {
        rest = next.strip_prefix(' ').unwrap_or(next).trim_start();
    }
    rest
}

/// Drop line-leading block syntax: blockquote `>`, heading `#`, list and task
/// markers.
fn strip_block_prefix(line: &str) -> &str {
    let mut rest = strip_quote_prefix(line);
    let bytes = rest.as_bytes();
    let hashes = bytes.iter().take_while(|&&b| b == b'#').count();
    if (1..=6).contains(&hashes)
        && (hashes == rest.len() || bytes[hashes] == b' ' || bytes[hashes] == b'\t')
    {
        rest = rest[hashes..].trim_start();
    }
    if let Some(after) = strip_list_marker(rest) {
        rest = after;
    }
    if let Some(after) = strip_task_marker(rest) {
        rest = after;
    }
    rest
}

fn strip_list_marker(rest: &str) -> Option<&str> {
    let bytes = rest.as_bytes();
    if bytes.len() >= 2 && matches!(bytes[0], b'-' | b'*' | b'+') && bytes[1] == b' ' {
        return Some(rest[2..].trim_start());
    }
    let digits = bytes.iter().take_while(|b| b.is_ascii_digit()).count();
    if digits > 0
        && digits <= 9
        && digits + 1 < bytes.len()
        && matches!(bytes[digits], b'.' | b')')
        && bytes[digits + 1] == b' '
    {
        return Some(rest[digits + 2..].trim_start());
    }
    None
}

fn strip_task_marker(rest: &str) -> Option<&str> {
    let bytes = rest.as_bytes();
    if bytes.len() >= 4
        && bytes[0] == b'['
        && bytes[2] == b']'
        && bytes[3] == b' '
        && matches!(bytes[1], b' ' | b'x' | b'X')
    {
        return Some(rest[4..].trim_start());
    }
    None
}

/// Replace `` `code` `` spans with their inner text (unmatched backticks stay
/// literal).
fn strip_code_spans(line: &str) -> String {
    let bytes = line.as_bytes();
    let mut out = String::with_capacity(line.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'`' {
            let run = bytes[i..].iter().take_while(|&&b| b == b'`').count();
            let mut j = i + run;
            let mut close = None;
            while j < bytes.len() {
                if bytes[j] == b'`' {
                    let other = bytes[j..].iter().take_while(|&&b| b == b'`').count();
                    if other == run {
                        close = Some(j);
                        break;
                    }
                    j += other;
                } else {
                    j += 1;
                }
            }
            if let Some(end) = close {
                let inner = &line[i + run..end];
                // CommonMark: one leading and one trailing space are stripped
                // when both are present and the content is not all spaces.
                let inner = match (inner.strip_prefix(' '), inner.strip_suffix(' ')) {
                    (Some(left), Some(right)) if !left.is_empty() && !left.bytes().all(|b| b == b' ') => {
                        right
                    }
                    _ => inner,
                };
                out.push_str(inner);
                i = end + run;
                continue;
            }
            out.push_str(&line[i..i + run]);
            i += run;
            continue;
        }
        let ch = line[i..].chars().next().unwrap_or('\u{0}');
        out.push(ch);
        i += ch.len_utf8().max(1);
    }
    out
}

/// Reduce inline links, images and wiki links to their visible text.
fn strip_links(line: &str) -> String {
    let bytes = line.as_bytes();
    let mut out = String::with_capacity(line.len());
    let mut i = 0;
    while i < bytes.len() {
        let b = bytes[i];
        if b == b'!' && bytes.get(i + 1) == Some(&b'[') && bytes.get(i + 2) == Some(&b'[') {
            if let Some((text, end)) = parse_wiki_link(&line[i + 1..]) {
                out.push_str(&text);
                i += 1 + end;
                continue;
            }
        }
        if b == b'!' && bytes.get(i + 1) == Some(&b'[') {
            if let Some((text, end)) = parse_bracket_link(&line[i + 1..]) {
                out.push_str(&text);
                i += 1 + end;
                continue;
            }
        }
        if b == b'[' {
            if bytes.get(i + 1) == Some(&b'[') {
                if let Some((text, end)) = parse_wiki_link(&line[i..]) {
                    out.push_str(&text);
                    i += end;
                    continue;
                }
            }
            if let Some((text, end)) = parse_bracket_link(&line[i..]) {
                out.push_str(&text);
                i += end;
                continue;
            }
        }
        let ch = line[i..].chars().next().unwrap_or('\u{0}');
        out.push(ch);
        i += ch.len_utf8().max(1);
    }
    out
}

/// Parse `[text](url "title")` or `[text][ref]` starting at `s[0] == '['`.
/// Returns the visible text and the number of bytes consumed.
fn parse_bracket_link(s: &str) -> Option<(String, usize)> {
    let bytes = s.as_bytes();
    debug_assert_eq!(bytes.first(), Some(&b'['));
    let close = find_matching(bytes, 0, b'[', b']')?;
    let text = s[1..close].to_string();
    let after = close + 1;
    if bytes.get(after) == Some(&b'(') {
        let paren_close = find_matching(bytes, after, b'(', b')')?;
        return Some((text, paren_close + 1));
    }
    if bytes.get(after) == Some(&b'[') {
        let ref_close = find_matching(bytes, after, b'[', b']')?;
        return Some((text, ref_close + 1));
    }
    None
}

/// Parse `[[target]]` / `[[target|alias]]` starting at `s[0..2] == "[["`.
fn parse_wiki_link(s: &str) -> Option<(String, usize)> {
    let rest = s.strip_prefix("[[")?;
    let close = rest.find("]]")?;
    let inner = &rest[..close];
    if inner.is_empty() {
        return None;
    }
    let text = inner.rsplit('|').next().unwrap_or(inner);
    let text = text.trim();
    if text.is_empty() {
        return None;
    }
    Some((text.to_string(), 2 + close + 2))
}

/// Byte index of the delimiter matching the opener at `open`, honouring
/// backslash escapes and one level of nesting.
fn find_matching(bytes: &[u8], open: usize, opener: u8, closer: u8) -> Option<usize> {
    let mut depth = 0usize;
    let mut i = open;
    while i < bytes.len() {
        let b = bytes[i];
        if b == b'\\' {
            i += 2;
            continue;
        }
        if b == opener {
            depth += 1;
        } else if b == closer {
            depth = depth.checked_sub(1)?;
            if depth == 0 {
                return Some(i);
            }
        }
        i += 1;
    }
    None
}

/// Drop emphasis delimiter runs (`*`, `**`, `_`, `__`, `~~`) that flank text
/// the way Markdown emphasis does; intraword `_`/`*` (e.g. `snake_case`,
/// `2 * 3 * 4`) stay literal.
fn strip_emphasis(line: &str) -> String {
    let bytes = line.as_bytes();
    let mut out = String::with_capacity(line.len());
    let mut i = 0;
    while i < bytes.len() {
        let b = bytes[i];
        if matches!(b, b'*' | b'_' | b'~') {
            let run = bytes[i..].iter().take_while(|&&x| x == b).count();
            let prev = line[..i].chars().next_back();
            let next = line[i + run..].chars().next();
            let removable = if b == b'~' { run >= 2 } else { run <= 3 };
            if removable && is_emphasis_delimiter(b, prev, next) {
                i += run;
                continue;
            }
            out.push_str(&line[i..i + run]);
            i += run;
            continue;
        }
        let ch = line[i..].chars().next().unwrap_or('\u{0}');
        out.push(ch);
        i += ch.len_utf8().max(1);
    }
    out
}

/// Whether a delimiter run of `marker` between `prev` and `next` opens or
/// closes emphasis. Word-internal `_` never delimits, and `*`/`_` inside a
/// word (`a*b`) stay literal.
fn is_emphasis_delimiter(marker: u8, prev: Option<char>, next: Option<char>) -> bool {
    let left_boundary = match prev {
        None => true,
        Some(c) => c.is_whitespace() || !c.is_alphanumeric(),
    };
    let right_boundary = match next {
        None => true,
        Some(c) => c.is_whitespace() || !c.is_alphanumeric(),
    };
    let opens = left_boundary && next.is_some_and(|c| !c.is_whitespace());
    let closes = right_boundary && prev.is_some_and(|c| !c.is_whitespace());
    if marker == b'_' {
        // Underscore emphasis is not allowed intraword: `_x_` / `x_x` do not
        // delimit, while `_italic_` and `__bold__` do.
        let prev_alnum = prev.is_some_and(|c| c.is_alphanumeric());
        let next_alnum = next.is_some_and(|c| c.is_alphanumeric());
        let opens = !prev_alnum && next.is_some_and(|c| !c.is_whitespace());
        let closes = !next_alnum && prev.is_some_and(|c| !c.is_whitespace());
        return opens || closes;
    }
    opens || closes
}

/// Collapse whitespace runs so a snippet derived from a window reads normally.
fn flatten(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// Byte offset in `flatten(window)` of the character at
/// `window[anchor_rel]`, where that character is the first character of a
/// match (never whitespace).
///
/// [`flatten`] joins whitespace-separated tokens with a single space and trims
/// both ends, so the prefix before the anchor contributes the same tokens,
/// each joined by one space; when the prefix ends with whitespace before the
/// anchor, one separating space sits between the prefix's last token and the
/// anchor (unless the prefix has no token at all, in which case leading
/// whitespace is trimmed away). When the anchor directly follows the prefix's
/// last character (a substring match inside a word), the token simply
/// continues, so the offset is the flattened prefix length.
fn flattened_offset(window: &str, anchor_rel: usize) -> usize {
    let prefix = &window[..anchor_rel];
    let mut tokens = prefix.split_whitespace();
    let first = tokens.next().map(str::len).unwrap_or(0);
    if first == 0 {
        // Nothing but whitespace before the anchor: flatten trimmed it.
        return 0;
    }
    let joined: usize = first + tokens.map(|token| 1 + token.len()).sum::<usize>();
    let ends_with_ws = prefix.chars().next_back().is_some_and(char::is_whitespace);
    if ends_with_ws {
        joined + 1
    } else {
        joined
    }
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
    collect_spans_limited(text, needles, mode, cut_left, cut_right, MAX_SPANS)
}

/// [`collect_spans`] with an explicit span cap (snippet rendering keeps the
/// [`MAX_SPANS`] bound; block target splitting scans a whole cleaned block).
fn collect_spans_limited(
    text: &str,
    needles: &[String],
    mode: SearchMode,
    cut_left: bool,
    cut_right: bool,
    limit: usize,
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
                if spans.len() >= limit {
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
                    if spans.len() >= limit {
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

    #[test]
    fn clean_block_text_drops_fenced_code_and_reduces_markdown_noise() {
        // Fenced code (with info string) is removed together with its body.
        let text = "Intro line\n\n```js\nfunction hello(name) {\n  return \"你好，\" + name;\n}\n```\n\nOutro line";
        let cleaned = clean_block_text(text);
        assert_eq!(cleaned, "Intro line\nOutro line");
        assert!(!cleaned.contains("function hello"));
        assert!(!cleaned.contains("```"));

        // Tilde fences and quoted fences are dropped the same way.
        assert_eq!(clean_block_text("a\n~~~\nraw\n~~~\nb"), "a\nb");
        assert_eq!(clean_block_text("> ```\n> code\n> ```\n> quoted"), "quoted");

        // Emphasis and inline code markers for a heading line.
        assert_eq!(clean_block_text("**粗体**、*斜体*、`行内代码`"), "粗体、斜体、行内代码");

        // Heading, list, task, quote and link prefixes reduce to their text.
        let lines = "# 标题\n- 无序项\n  - 嵌套项\n- [x] 完成项\n1. 有序项\n> 引用一句\n[帮助](https://commonmark.org/help) 与 ![[笔记]]";
        let cleaned = clean_block_text(lines);
        assert_eq!(
            cleaned,
            "标题\n无序项\n嵌套项\n完成项\n有序项\n引用一句\n帮助 与 笔记"
        );
        // `[0]` here is not a task marker, so literal brackets stay as-is.
        assert_eq!(clean_block_text("the array[0] value"), "the array[0] value");
        // Underscores inside identifiers are not emphasis.
        assert_eq!(clean_block_text("snake_case_name stays"), "snake_case_name stays");
        // `[text]` without a following target is left alone.
        assert_eq!(clean_block_text("see [link] here"), "see [link] here");
    }

    #[test]
    fn target_snippets_require_a_match_in_clean_text() {
        let terms = terms(&["hello"]);
        // Code-only match: the fence is stripped, so no target is produced.
        let cleaned = clean_block_text("```js\nfunction hello() {}\n```");
        assert!(target_snippets(&cleaned, &terms, SearchMode::Substring, MAX_TARGETS).is_empty());
        // A match in the prose still snippets the prose without the fence.
        let cleaned = clean_block_text("前文介绍\n```js\nlet x = 1;\n```\n后文 hello");
        let targets = target_snippets(&cleaned, &terms, SearchMode::Substring, MAX_TARGETS);
        assert_eq!(targets.len(), 1);
        let snippet = &targets[0].snippet;
        assert!(snippet.contains("[hello]"), "snippet was {snippet:?}");
        assert!(!snippet.contains("```"));
        assert_eq!(targets[0].anchor, 0);
    }

    #[test]
    fn target_snippets_split_one_block_into_windows_per_match_span() {
        // One paragraph block holding a whole Markdown note: three paragraphs
        // mention the term, a fenced block mentions it too (stripped). Each
        // prose paragraph becomes its own target, in document order.
        let body = "第一段提到蓝鲸目标。\n\n第二段没有关键词。\n\n第二段也提到蓝鲸目标。\n\n```js\n// 蓝鲸目标 in code\n```\n\n第三段再次提到蓝鲸目标。";
        let cleaned = clean_block_text(body);
        let whale = terms(&["蓝鲸目标"]);
        let targets = target_snippets(&cleaned, &whale, SearchMode::Substring, MAX_TARGETS);
        assert_eq!(targets.len(), 3, "targets were {targets:?}");
        for target in &targets {
            assert!(target.snippet.contains("[蓝鲸目标]"), "target was {target:?}");
            assert!(!target.snippet.contains("```"), "fence leaked: {target:?}");
        }
        // The first window starts at the first paragraph and keeps the second
        // paragraph's match inside its 160-char span; the third is a separate
        // window further down.
        assert!(targets[0].snippet.starts_with("第一段提到[蓝鲸目标]。"), "target was {:?}", targets[0]);
        assert!(targets[1].snippet.contains("第三段再次提到[蓝鲸目标]。"), "target was {:?}", targets[1]);
        // The first target's own match is the first highlight; the later
        // targets share that same window (all three matches fit inside the
        // 160-char span) and are anchored at the 2nd and 3rd highlight.
        assert_eq!(targets[0].anchor, 0);
        assert_eq!(targets[1].anchor, 1);
        assert_eq!(targets[2].anchor, 2);
    }

    #[test]
    fn target_snippets_report_anchor_index_when_leading_context_has_matches() {
        // Every line fits in one window, so the three matches on three lines
        // stay three targets (different lines are distinct targets) sharing the
        // same rendered snippet. The second target's own match is the second
        // highlight in that window — not the first and not the last — so its
        // anchor index is 1; the third is 2.
        let body = "开头就是目标。\n第二段也写着目标。\n\n第三段。\n\n第四段还有目标。";
        let cleaned = clean_block_text(body);
        let targets = target_snippets(&cleaned, &terms(&["目标"]), SearchMode::Substring, MAX_TARGETS);
        assert_eq!(targets.len(), 3, "targets were {targets:?}");
        assert_eq!(targets[0].snippet, targets[1].snippet);
        assert_eq!(targets[0].anchor, 0);
        assert_eq!(targets[1].anchor, 1);
        assert_eq!(targets[2].anchor, 2);
        let highlighted = targets[1].snippet.matches('[').count();
        assert_eq!(highlighted, 3, "snippet was {:?}", targets[1].snippet);
    }

    #[test]
    fn anchor_index_survives_whitespace_collapsed_before_the_anchor() {
        // The anchors are preceded by whitespace runs that `flatten` collapses
        // into single spaces, and by a multiple-newline gap; every target's
        // anchor must still point at its own highlight.
        let body = "one target   here\n\nand target\t\ttoo\ntarget end";
        let cleaned = clean_block_text(body);
        let targets = target_snippets(&cleaned, &terms(&["target"]), SearchMode::Substring, MAX_TARGETS);
        assert_eq!(targets.len(), 3, "targets were {targets:?}");
        for (index, target) in targets.iter().enumerate() {
            assert_eq!(target.anchor, index, "target {index}: {:?}", target);
        }
        // Anchor of the last target is the last highlight in the snippet.
        let snippet = &targets[2].snippet;
        let last_open = snippet.matches('[').count() - 1;
        assert_eq!(targets[2].anchor, last_open, "snippet was {snippet:?}");
    }

    #[test]
    fn target_snippets_dedup_short_repeats_but_keep_distant_ones() {
        // One short line repeating the term five times: every window covers the
        // whole line and renders the same snippet, so it collapses to one.
        let cleaned = clean_block_text("你好，你好，你好，你好，你好");
        let targets = target_snippets(&cleaned, &terms(&["你好"]), SearchMode::Substring, MAX_TARGETS);
        assert_eq!(targets.len(), 1, "targets were {targets:?}");
        assert!(targets[0].snippet.contains("[你好]"));
        assert_eq!(targets[0].anchor, 0);
        // A long line with the same term twice, far apart (> SNIPPET_WIDTH):
        // two different windows.
        let filler = "填充文字".repeat(60);
        let long = format!("需求目标 {} 需求目标 {}", filler, filler);
        let targets = target_snippets(&long, &terms(&["需求目标"]), SearchMode::Substring, MAX_TARGETS);
        assert_eq!(targets.len(), 2, "targets were {targets:?}");
        assert_ne!(targets[0].snippet, targets[1].snippet);
        assert_eq!(targets[0].anchor, 0);
        assert_eq!(targets[1].anchor, 0);
        // Same line with two terms: one window carrying both highlights; only
        // the first span anchors a target, so one target with anchor 0.
        let cleaned = clean_block_text("alpha and beta share this line");
        let targets = target_snippets(
            &cleaned,
            &terms(&["alpha", "beta"]),
            SearchMode::Prefix,
            MAX_TARGETS,
        );
        assert_eq!(targets.len(), 1, "targets were {targets:?}");
        assert!(targets[0].snippet.contains("[alpha]") && targets[0].snippet.contains("[beta]"), "{:?}", targets[0]);
        assert_eq!(targets[0].anchor, 0);
    }
}
