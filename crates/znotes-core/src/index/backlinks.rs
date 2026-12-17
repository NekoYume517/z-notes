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

/// One outgoing link of a note, resolved or not.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct OutgoingLink {
    /// Raw target text as written inside `[[…]]`.
    pub target: String,
    /// Resolved destination note id, or `None` while the target does not exist.
    pub note_id: Option<i64>,
    /// Resolved destination note title, or `None` while unresolved.
    pub note_title: Option<String>,
    /// Stable uid of the source block containing the link.
    pub block_uid: String,
}

/// Another note that mentions the queried note's title as plain text without
/// linking to it through `[[…]]`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct UnlinkedMention {
    /// Id of the note that mentions the title.
    pub note_id: i64,
    /// Title of that note.
    pub note_title: String,
    /// Short plain-text excerpt around the first mention.
    pub snippet: String,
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

/// List every outgoing wiki link of `note_id`: resolved targets carry the
/// destination note id + title, unresolved ones keep `None`.
///
/// Duplicate targets (the same `[[target]]` in several blocks) collapse into
/// one row; a resolved row wins over an unresolved duplicate. Self-links (a
/// note linking to its own title) are omitted because they are not a reference
/// to another note. Rows are ordered by `target` for deterministic output.
pub fn outlinks(conn: &Connection, note_id: i64) -> TreeResult<Vec<OutgoingLink>> {
    let mut stmt = conn.prepare(
        "SELECT l.target, l.dst_node_id, n.title, n.deleted, b.uid \
         FROM links l \
         JOIN blocks b ON b.id = l.src_block_id \
         LEFT JOIN nodes n ON n.id = l.dst_node_id \
         WHERE b.node_id = ?1 \
         ORDER BY l.target, l.dst_node_id, b.id",
    )?;
    let rows = stmt
        .query_map([note_id], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, Option<i64>>(1)?,
                row.get::<_, Option<String>>(2)?,
                row.get::<_, Option<i64>>(3)?,
                row.get::<_, String>(4)?,
            ))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;

    // Index by target; a later resolved row replaces an earlier unresolved one
    // at the same position so the sort stays stable.
    let mut positions: std::collections::HashMap<String, usize> = std::collections::HashMap::new();
    let mut out: Vec<OutgoingLink> = Vec::new();
    for (target, dst_id, dst_title, dst_deleted, block_uid) in rows {
        if dst_id == Some(note_id) && dst_title.is_some() {
            // A self-link resolving to the queried note: omit.
            continue;
        }
        let resolved = match (dst_id, dst_title, dst_deleted) {
            (Some(id), Some(title), Some(0)) if id != note_id => Some((id, title)),
            _ => None,
        };
        if let Some(&index) = positions.get(&target) {
            if out[index].note_id.is_none() && resolved.is_some() {
                let (id, title) = resolved.unwrap();
                out[index].note_id = Some(id);
                out[index].note_title = Some(title);
                out[index].block_uid = block_uid;
            }
            continue;
        }
        positions.insert(target.clone(), out.len());
        let (note_id_resolved, note_title) = match resolved {
            Some((id, title)) => (Some(id), Some(title)),
            None => (None, None),
        };
        out.push(OutgoingLink {
            target,
            note_id: note_id_resolved,
            note_title,
            block_uid,
        });
    }
    Ok(out)
}

/// Escape `%`, `_` and `\` for a SQLite `LIKE … ESCAPE '\'` pattern.
fn escape_like(value: &str) -> String {
    let mut escaped = String::with_capacity(value.len());
    for ch in value.chars() {
        match ch {
            '\\' | '%' | '_' => {
                escaped.push('\\');
                escaped.push(ch);
            }
            _ => escaped.push(ch),
        }
    }
    escaped
}

/// Find the first plain-text mention of `title` in `content`, ignoring text
/// inside `[[…]]` wiki links. Returns a compact excerpt around the match.
fn plain_mention_snippet(content: &str, title: &str) -> Option<String> {
    let needle = title.to_lowercase();
    if needle.is_empty() {
        return None;
    }
    let links = extract_links(content);
    let mut gaps: Vec<(usize, &str)> = Vec::new();
    let mut cursor = 0usize;
    for link in &links {
        let start = link.start.min(content.len());
        let end = link.end.min(content.len());
        if start > cursor && content.is_char_boundary(cursor) && content.is_char_boundary(start) {
            gaps.push((cursor, &content[cursor..start]));
        }
        if end > cursor {
            cursor = end;
        }
    }
    if cursor < content.len() && content.is_char_boundary(cursor) {
        gaps.push((cursor, &content[cursor..]));
    }

    for (gap_start, gap) in gaps {
        let lower = gap.to_lowercase();
        let Some(rel) = lower.find(&needle) else {
            continue;
        };
        if !gap.is_char_boundary(rel) {
            continue;
        }
        // Take at most 30 chars before and 48 after the mention, then collapse
        // whitespace so multi-line paragraphs read as a single snippet line.
        let before_skip = gap[..rel].chars().count().saturating_sub(30);
        let before_byte = gap[..rel]
            .char_indices()
            .nth(before_skip)
            .map(|(index, _)| index)
            .unwrap_or(0);
        let title_chars = title.chars().count().max(1);
        let after_start = gap[rel..]
            .char_indices()
            .nth(title_chars)
            .map(|(index, _)| rel + index)
            .unwrap_or(gap.len());
        let after_byte = gap[after_start..]
            .char_indices()
            .nth(48)
            .map(|(index, _)| after_start + index)
            .unwrap_or(gap.len());
        let collapsed = gap[before_byte..after_byte]
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ");
        if collapsed.is_empty() {
            continue;
        }
        let prefix = if gap_start + before_byte > 0 { "…" } else { "" };
        let suffix = if gap_start + after_byte < content.len() {
            "…"
        } else {
            ""
        };
        return Some(format!("{prefix}{collapsed}{suffix}"));
    }
    None
}

/// List other live notes that mention `note_id`'s title as plain text without
/// an existing `[[…]]` link to the note.
///
/// A candidate note is skipped when it already links to `note_id` (it appears
/// as a backlink instead) and occurrences inside any `[[…]]` span are ignored.
/// Each note contributes at most one row, with an excerpt around its first
/// plain-text mention. Notes are ordered by most recently updated first.
pub fn unlinked_mentions(conn: &Connection, note_id: i64) -> TreeResult<Vec<UnlinkedMention>> {
    let title: Option<String> = conn
        .query_row(
            "SELECT title FROM nodes WHERE id = ?1 AND deleted = 0 AND type = 'note'",
            [note_id],
            |row| row.get::<_, String>(0),
        )
        .optional()?;
    let Some(title) = title else {
        return Ok(Vec::new());
    };
    let trimmed = title.trim();
    if trimmed.is_empty() {
        return Ok(Vec::new());
    }

    // Notes that already link here are backlinks, not unlinked mentions.
    let mut linked_sources: HashSet<i64> = HashSet::new();
    {
        let mut stmt = conn.prepare(
            "SELECT DISTINCT b.node_id \
             FROM links l JOIN blocks b ON b.id = l.src_block_id \
             WHERE l.dst_node_id = ?1",
        )?;
        let rows = stmt.query_map([note_id], |row| row.get::<_, i64>(0))?;
        for row in rows {
            linked_sources.insert(row?);
        }
    }

    let pattern = format!("%{}%", escape_like(trimmed));
    let mut stmt = conn.prepare(
        "SELECT b.node_id, n.title, b.content \
         FROM blocks b JOIN nodes n ON n.id = b.node_id \
         WHERE n.deleted = 0 AND n.type = 'note' AND b.node_id <> ?1 \
           AND b.content LIKE ?2 ESCAPE '\\' \
         ORDER BY n.updated_at DESC, n.id, b.id",
    )?;
    let rows = stmt
        .query_map(params![note_id, pattern], |row| {
            Ok((
                row.get::<_, i64>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
            ))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;

    let mut seen: HashSet<i64> = HashSet::new();
    let mut out: Vec<UnlinkedMention> = Vec::new();
    for (source_id, source_title, content) in rows {
        if linked_sources.contains(&source_id) || !seen.insert(source_id) {
            continue;
        }
        if let Some(snippet) = plain_mention_snippet(&content, trimmed) {
            out.push(UnlinkedMention {
                note_id: source_id,
                note_title: source_title,
                snippet,
            });
        }
    }
    Ok(out)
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
