//! Backlinks, unresolved links and `[[…]]` completion (N17).
//!
//! This module is the read/write side of the N10 `links` table and the N7
//! wiki-link parser ([`crate::md::links::extract_links`]). It answers the
//! questions a note editor's "linked mentions" panel asks:
//!
//! * [`backlinks`] — which notes link *to* a given note (resolved edges only,
//!   i.e. `links.dst_node_id` points at it);
//! * [`list_all_links`] — every resolved note-to-note edge in one query, for
//!   whole-vault consumers such as the graph view;
//! * [`unresolved_links`] — which outgoing links of a note have no matching
//!   note yet (`dst_node_id IS NULL`), so the UI can offer to create one;
//! * [`complete`] — fuzzy title completion for the `[[` autocomplete popup;
//! * [`retarget`] — repair `links.dst_node_id` in bulk after a note is renamed;
//! * [`reindex_block`] — re-extract a block's links and resolve each target.
//!
//! Everything is Tauri-free and operates on a plain [`rusqlite::Connection`].

use std::collections::HashSet;

use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};

use crate::md::links::extract_links;
use crate::tree::{TreeError, TreeResult};

/// One resolved incoming link: a note that links to the queried note.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Backlink {
    /// Id of the note that contains the link.
    pub note_id: i64,
    /// Title of that note.
    pub note_title: String,
    /// Raw target text as written inside `[[…]]`.
    pub target: String,
}

/// One outgoing link of a note whose target does not resolve to any note.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct UnresolvedLink {
    /// Raw target text that has no matching note.
    pub target: String,
    /// Stable uid of the source block, for highlighting the exact position.
    pub block_uid: String,
}

/// The combined panel payload for one note.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BacklinkReport {
    /// The note the report was built for.
    pub note_id: i64,
    /// Notes linking to this note, most-recently edited first.
    pub backlinks: Vec<Backlink>,
    /// Outgoing links from this note that do not resolve yet.
    pub unresolved: Vec<UnresolvedLink>,
}

/// One `[[` completion candidate.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LinkCompletion {
    pub note_id: i64,
    pub title: String,
}

/// Default number of completion candidates returned when the caller passes 0.
pub const DEFAULT_COMPLETION_LIMIT: u32 = 20;

/// List notes that link to `note_id` through a resolved `links` edge.
///
/// Several links from the same source note to different targets appear as
/// separate rows (each carries its own `target`); the frontend groups them by
/// note. The queried note itself is excluded, as are soft-deleted sources.
pub fn backlinks(conn: &Connection, note_id: i64) -> TreeResult<Vec<Backlink>> {
    let mut stmt = conn.prepare(
        "SELECT DISTINCT n.id, n.title, l.target \
         FROM links l \
         JOIN blocks b ON b.id = l.src_block_id \
         JOIN nodes n ON n.id = b.node_id \
         WHERE l.dst_node_id = ?1 AND n.deleted = 0 AND n.id <> ?1 \
         ORDER BY n.updated_at DESC, n.id, l.target",
    )?;
    let rows = stmt.query_map([note_id], |row| {
        Ok(Backlink {
            note_id: row.get(0)?,
            note_title: row.get(1)?,
            target: row.get(2)?,
        })
    })?;
    Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
}

/// List every resolved note-to-note edge in the vault in one query.
///
/// This is the whole-vault sibling of [`backlinks`]: instead of one query per
/// note (which costs an IPC round trip and a fresh `open_db` each time), a
/// caller that needs the complete link graph reads it here. Rows are
/// `(src_node_id, dst_node_id)` pairs — the note that contains the link and
/// the note it resolves to — with self-links and edges whose source or target
/// is soft-deleted removed, and duplicate note pairs collapsed.
///
/// The result is ordered by `(src_node_id, dst_node_id)` so callers (and
/// tests) get a deterministic sequence.
pub fn list_all_links(conn: &Connection) -> TreeResult<Vec<(i64, i64)>> {
    let mut stmt = conn.prepare(
        "SELECT DISTINCT b.node_id, l.dst_node_id \
         FROM links l \
         JOIN blocks b ON b.id = l.src_block_id \
         JOIN nodes src ON src.id = b.node_id \
         JOIN nodes dst ON dst.id = l.dst_node_id \
         WHERE l.dst_node_id IS NOT NULL AND src.deleted = 0 AND dst.deleted = 0 \
           AND b.node_id <> l.dst_node_id \
         ORDER BY b.node_id, l.dst_node_id",
    )?;
    let rows = stmt.query_map([], |row| Ok((row.get::<_, i64>(0)?, row.get::<_, i64>(1)?)))?;
    Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
}

/// List outgoing links of `note_id` whose target has no matching note.
pub fn unresolved_links(conn: &Connection, note_id: i64) -> TreeResult<Vec<UnresolvedLink>> {
    let mut stmt = conn.prepare(
        "SELECT DISTINCT l.target, b.uid \
         FROM links l \
         JOIN blocks b ON b.id = l.src_block_id \
         WHERE b.node_id = ?1 AND l.dst_node_id IS NULL \
         ORDER BY l.target",
    )?;
    let rows = stmt.query_map([note_id], |row| {
        Ok(UnresolvedLink {
            target: row.get(0)?,
            block_uid: row.get(1)?,
        })
    })?;
    Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
}

/// Build the combined backlink + unresolved report for one note.
pub fn report(conn: &Connection, note_id: i64) -> TreeResult<BacklinkReport> {
    Ok(BacklinkReport {
        note_id,
        backlinks: backlinks(conn, note_id)?,
        unresolved: unresolved_links(conn, note_id)?,
    })
}

/// Resolve a raw link target to a node id, matching titles case-insensitively.
///
/// Notes win over other node types when two rows share a title, and the
/// lowest id breaks any remaining tie so the result is deterministic.
pub fn resolve_target(conn: &Connection, target: &str) -> TreeResult<Option<i64>> {
    let target = target.trim();
    if target.is_empty() {
        return Ok(None);
    }
    let id = conn
        .query_row(
            "SELECT id FROM nodes \
             WHERE deleted = 0 AND title = ?1 COLLATE NOCASE \
             ORDER BY (type = 'note') DESC, id \
             LIMIT 1",
            [target],
            |row| row.get::<_, i64>(0),
        )
        .optional()?;
    Ok(id)
}

/// Re-extract the wiki links of one block and persist them in `links`.
///
/// Existing rows for the block are replaced, so editing a block keeps the
/// table in sync. Duplicate targets are collapsed (the schema enforces
/// `UNIQUE(src_block_id, target)`), and each target is resolved immediately.
/// Returns the number of distinct links stored.
pub fn reindex_block(conn: &Connection, block_id: i64, content: &str) -> TreeResult<usize> {
    let extracted = extract_links(content);
    let mut seen: HashSet<String> = HashSet::new();
    let tx = conn.unchecked_transaction()?;
    tx.execute("DELETE FROM links WHERE src_block_id = ?1", [block_id])?;
    let mut stored = 0usize;
    for link in extracted {
        if link.target.trim().is_empty() || !seen.insert(link.target.clone()) {
            continue;
        }
        let dst = resolve_target(&tx, &link.target)?;
        tx.execute(
            "INSERT INTO links (src_block_id, target, dst_node_id) VALUES (?1, ?2, ?3)",
            params![block_id, link.target, dst],
        )?;
        stored += 1;
    }
    tx.commit()?;
    Ok(stored)
}

/// Repair every link whose raw target equals `old_title`, pointing it at
/// `node_id`. Returns the number of links rewritten.
///
/// Call this after renaming a note from `old_title` to its new title: links
/// elsewhere that still say `[[old_title]]` should now resolve to the renamed
/// note instead of becoming dangling.
pub fn retarget(conn: &Connection, old_title: &str, node_id: i64) -> TreeResult<usize> {
    let old_title = old_title.trim();
    if old_title.is_empty() {
        return Err(TreeError::Invalid(
            "cannot retarget links from an empty title".into(),
        ));
    }
    // Ensure the destination exists and is not deleted.
    crate::tree::get_node(conn, node_id)?;
    let changed = conn.execute(
        "UPDATE links SET dst_node_id = ?1 WHERE target = ?2 COLLATE NOCASE",
        params![node_id, old_title],
    )?;
    Ok(changed)
}

/// Rank a title against a query for `[[` completion. Lower is better.
///
/// The tiers are, in order: exact match, prefix, substring, and finally a
/// subsequence ("fuzzy") match. Case is ignored throughout.
pub fn score_title(title: &str, query: &str) -> Option<u8> {
    let title_lower = title.to_lowercase();
    let query_lower = query.trim().to_lowercase();
    if query_lower.is_empty() {
        return Some(0);
    }
    if title_lower == query_lower {
        Some(0)
    } else if title_lower.starts_with(&query_lower) {
        Some(1)
    } else if title_lower.contains(&query_lower) {
        Some(2)
    } else if is_subsequence(&title_lower, &query_lower) {
        Some(3)
    } else {
        None
    }
}

/// Whether every char of `needle` appears in `haystack` in order.
fn is_subsequence(haystack: &str, needle: &str) -> bool {
    let mut chars = haystack.chars();
    needle
        .chars()
        .all(|wanted| chars.any(|candidate| candidate == wanted))
}

/// Fuzzy-match note titles for `[[` completion.
///
/// An empty query lists the most recently updated notes. Otherwise candidates
/// are ranked by [`score_title`], then by title length and title, so the
/// shortest closest match comes first. `limit == 0` falls back to
/// [`DEFAULT_COMPLETION_LIMIT`].
pub fn complete(conn: &Connection, query: &str, limit: u32) -> TreeResult<Vec<LinkCompletion>> {
    let limit = if limit == 0 {
        DEFAULT_COMPLETION_LIMIT
    } else {
        limit.min(100)
    } as usize;
    let query = query.trim();

    let mut stmt = conn.prepare(
        "SELECT id, title FROM nodes \
         WHERE deleted = 0 AND type = 'note' AND title <> '' \
         ORDER BY updated_at DESC, id",
    )?;
    let all = stmt
        .query_map([], |row| {
            Ok(LinkCompletion {
                note_id: row.get(0)?,
                title: row.get(1)?,
            })
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;

    if query.is_empty() {
        return Ok(all.into_iter().take(limit).collect());
    }

    let mut scored: Vec<(u8, usize, String, i64, String)> = all
        .into_iter()
        .filter_map(|item| {
            score_title(&item.title, query).map(|score| {
                (
                    score,
                    item.title.chars().count(),
                    item.title.to_lowercase(),
                    item.note_id,
                    item.title,
                )
            })
        })
        .collect();
    scored.sort_by(|a, b| {
        (a.0, a.1, &a.2, a.3).cmp(&(b.0, b.1, &b.2, b.3))
    });
    Ok(scored
        .into_iter()
        .take(limit)
        .map(|(_, _, _, note_id, title)| LinkCompletion { note_id, title })
        .collect())
}
