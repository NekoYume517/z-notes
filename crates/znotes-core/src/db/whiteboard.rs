//! Whiteboard layout storage (N35 rework).
//!
//! A whiteboard is a *view* of one note, not a second document. The Markdown
//! body owned by the editor stays the single source of truth; what this module
//! persists is presentation state that Markdown cannot express:
//!
//! * where each *section's* card sits on the canvas (world-space `x`/`y` plus
//!   the card's `width`/`height`),
//! * the visual links the user drew between two cards,
//! * the viewport (zoom + pan) the note was last left at.
//!
//! ## Identity is a section anchor, not a block uid
//! ------------------------------------------------------------------------
//! The first cut keyed cards by `blocks.uid`. That cannot work: the only save
//! the editor performs is `autosave → write_note → recovery::save_note_body`,
//! which *deletes every block row and re-inserts the whole body as a single
//! freshly-uid'd paragraph block*. There is no block tree in the database, and
//! every block-uid card is orphaned the first time the note is saved.
//!
//! A card therefore anchors to a **section** of the note's Markdown: a heading
//! plus the content beneath it (and, for text before the first heading, one
//! synthetic "正文" section). Section identity is derived from the document
//! *structure* — the heading title path and its occurrence among same-path
//! siblings — so it survives the wholesale block replace, a body reflow, and
//! even a round trip through Markdown. See [`sections_of`].
//!
//! The anchor key is `section:<level:title path>#<occurrence>` (path parts
//! joined by U+001F); the synthetic body section uses `section:body#0`. It
//! never depends on a rowid, a block uid, or database state.
//!
//! ## Orphans
//! ------------------------------------------------------------------------
//! A stored card whose anchor no longer matches any current section is an
//! *orphan*: [`load_layout`] reports it but keeps the row, and the same section
//! reappearing (undo, a re-added heading) restores the card automatically.
//! [`prune`] is the explicit "clean orphan layout" path that drops them.
//!
//! ## Cascade behaviour
//! ------------------------------------------------------------------------
//! All three tables reference `nodes(id) ON DELETE CASCADE`, so deleting a note
//! (or a subtree above it) leaves no whiteboard rows behind.

use std::collections::{HashMap, HashSet};

use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};
use thiserror::Error;

use super::DbError;

/// Separator between heading-path parts inside an anchor key.
pub const ANCHOR_PATH_SEP: char = '\u{1f}';

/// [`ANCHOR_PATH_SEP`] as a string slice, for `join`.
const ANCHOR_PATH_SEP_STR: &str = "\u{1f}";

/// Anchor key of the synthetic section holding text before the first heading.
pub const BODY_ANCHOR: &str = "section:body#0";

/// Errors raised by whiteboard operations.
#[derive(Debug, Error)]
pub enum WhiteboardError {
    /// The caller supplied something the contract does not allow (a self-link,
    /// an empty anchor, a non-finite coordinate, a duplicate card).
    #[error("invalid input: {0}")]
    Invalid(String),
    /// The note id does not exist.
    #[error("{0} not found")]
    NotFound(String),
    /// Underlying SQLite failure.
    #[error("sqlite error: {0}")]
    Sqlite(#[from] rusqlite::Error),
    /// Underlying database failure.
    #[error(transparent)]
    Db(#[from] DbError),
}

/// Convenience alias for results produced by this module.
pub type WhiteboardResult<T> = Result<T, WhiteboardError>;

/* -------------------------------------------------------------------------- */
/* Sections                                                                    */
/* -------------------------------------------------------------------------- */

/// One section of a note's Markdown: a heading plus the content beneath it, or
/// the leading "正文" section when text appears before any heading.
///
/// `anchor` is the stable key cards are stored under (see the module docs);
/// `title` is the heading text (or `正文`); `text` is the section body with the
/// heading line removed and surrounding whitespace trimmed; `level` is the
/// heading level (`0` for the synthetic body section).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Section {
    pub anchor: String,
    pub level: u8,
    pub title: String,
    pub text: String,
}

/// Split Markdown into its whiteboard sections.
///
/// Pure: it touches no database and holds no state, so the frontend mirror
/// (`sectionsOf`) and the orphan check below derive identical anchors from the
/// same bytes. ATX headings are recognised through the existing
/// [`crate::md`] parser; a heading path is the chain of enclosing headings plus
/// the heading itself, and `occurrence` disambiguates repeated heading paths.
///
/// Covered by tests: no heading, multiple levels, repeated headings, Chinese
/// titles, and an empty section (a heading with no content beneath it).
pub fn sections_of(markdown: &str) -> Vec<Section> {
    let doc = crate::md::parse_document(markdown);
    let body_start = doc.frontmatter.body_start.min(markdown.len());
    let headings = &doc.outline;

    let mut sections: Vec<Section> = Vec::new();
    let first_heading_offset = headings
        .first()
        .map(|heading| heading.byte_offset)
        .unwrap_or(markdown.len());
    let leading_end = first_heading_offset.min(markdown.len()).max(body_start);
    let leading = markdown
        .get(body_start..leading_end)
        .unwrap_or("")
        .trim();
    if !leading.is_empty() || headings.is_empty() {
        sections.push(Section {
            anchor: BODY_ANCHOR.to_string(),
            level: 0,
            title: "正文".to_string(),
            text: leading.to_string(),
        });
    }

    // `stack` holds the enclosing headings (level + text) still open; `counts`
    // records how many sections already claimed each path so repeated headings
    // get distinct occurrence indices.
    let mut stack: Vec<(u8, String)> = Vec::new();
    let mut counts: HashMap<String, usize> = HashMap::new();

    for (index, heading) in headings.iter().enumerate() {
        let heading_line_end = match markdown[heading.byte_offset.min(markdown.len())..].find('\n') {
            Some(relative) => heading.byte_offset + relative + 1,
            None => markdown.len(),
        };
        let next_offset = headings
            .get(index + 1)
            .map(|next| next.byte_offset)
            .unwrap_or(markdown.len());
        let text = markdown
            .get(heading_line_end.min(markdown.len())..next_offset.min(markdown.len()))
            .unwrap_or("")
            .trim()
            .to_string();

        while stack
            .last()
            .map(|(level, _)| *level >= heading.level)
            .unwrap_or(false)
        {
            stack.pop();
        }
        let mut parts: Vec<String> = stack
            .iter()
            .map(|(level, title)| format!("{level}:{title}"))
            .collect();
        parts.push(format!("{}:{}", heading.level, heading.text));
        let path_key = parts.join(ANCHOR_PATH_SEP_STR);

        let occurrence = {
            let slot = counts.entry(path_key.clone()).or_insert(0);
            let current = *slot;
            *slot += 1;
            current
        };
        let anchor = format!("section:{path_key}#{occurrence}");

        stack.push((heading.level, heading.text.clone()));
        sections.push(Section {
            anchor,
            level: heading.level,
            title: heading.text.clone(),
            text,
        });
    }

    sections
}

/* -------------------------------------------------------------------------- */
/* Row types                                                                   */
/* -------------------------------------------------------------------------- */

/// A note's saved viewport: the zoom factor and the pan offset in world units.
///
/// `pan_x`/`pan_y` are the world point at the canvas centre (the same convention
/// the graph camera uses), so a screen point maps to world space as
/// `(screen - centre) / zoom + pan`.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct WhiteboardViewport {
    pub zoom: f64,
    pub pan_x: f64,
    pub pan_y: f64,
}

impl Default for WhiteboardViewport {
    fn default() -> Self {
        Self {
            zoom: 1.0,
            pan_x: 0.0,
            pan_y: 0.0,
        }
    }
}

impl WhiteboardViewport {
    /// Whether every component is finite and the zoom is usable.
    pub fn is_valid(&self) -> bool {
        self.zoom.is_finite()
            && self.zoom > 0.0
            && self.pan_x.is_finite()
            && self.pan_y.is_finite()
    }
}

/// One placed card: a section anchor and its canvas rectangle.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct WhiteboardCard {
    pub anchor_key: String,
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

impl WhiteboardCard {
    /// A card at `(x, y)` with the default card size (the editor's initial box).
    pub fn new(anchor_key: impl Into<String>, x: f64, y: f64) -> Self {
        Self {
            anchor_key: anchor_key.into(),
            x,
            y,
            width: DEFAULT_CARD_WIDTH,
            height: DEFAULT_CARD_HEIGHT,
        }
    }

    /// A card with an explicit size.
    pub fn sized(anchor_key: impl Into<String>, x: f64, y: f64, width: f64, height: f64) -> Self {
        Self {
            anchor_key: anchor_key.into(),
            x,
            y,
            width,
            height,
        }
    }

    fn validate(&self) -> WhiteboardResult<()> {
        if self.anchor_key.trim().is_empty() {
            return Err(WhiteboardError::Invalid(
                "card anchor key must not be empty".into(),
            ));
        }
        for (label, value) in [
            ("x", self.x),
            ("y", self.y),
            ("width", self.width),
            ("height", self.height),
        ] {
            if !value.is_finite() {
                return Err(WhiteboardError::Invalid(format!(
                    "card {label} must be a finite number"
                )));
            }
        }
        if self.width <= 0.0 || self.height <= 0.0 {
            return Err(WhiteboardError::Invalid(
                "card width and height must be positive".into(),
            ));
        }
        Ok(())
    }
}

/// Default card size a newly placed section gets before the user resizes it.
pub const DEFAULT_CARD_WIDTH: f64 = 260.0;
/// Default card height (see [`DEFAULT_CARD_WIDTH`]).
pub const DEFAULT_CARD_HEIGHT: f64 = 120.0;

/// One directed visual link between two cards.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WhiteboardEdge {
    pub from_anchor: String,
    pub to_anchor: String,
    /// Optional caption drawn on the edge.
    pub label: Option<String>,
}

impl WhiteboardEdge {
    /// An unlabelled edge.
    pub fn new(from_anchor: impl Into<String>, to_anchor: impl Into<String>) -> Self {
        Self {
            from_anchor: from_anchor.into(),
            to_anchor: to_anchor.into(),
            label: None,
        }
    }

    /// Whether this edge is structurally allowed: both endpoints named, and not
    /// the same section (a self-link is always rejected).
    pub fn is_valid(&self) -> bool {
        let from = self.from_anchor.trim();
        let to = self.to_anchor.trim();
        !from.is_empty() && !to.is_empty() && from != to
    }

    fn validate(&self) -> WhiteboardResult<()> {
        if self.from_anchor.trim().is_empty() || self.to_anchor.trim().is_empty() {
            return Err(WhiteboardError::Invalid(
                "edge endpoints must not be empty".into(),
            ));
        }
        if self.from_anchor.trim() == self.to_anchor.trim() {
            return Err(WhiteboardError::Invalid(
                "an edge cannot connect a section to itself".into(),
            ));
        }
        Ok(())
    }
}

/// The complete whiteboard state of one note, as the view reads it once.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
pub struct WhiteboardLayout {
    /// The stored viewport; defaults to 100% and no pan for a never-laid-out
    /// note.
    pub viewport: WhiteboardViewport,
    /// Every stored card whose anchor still resolves to a section, ordered by
    /// `(y, x, anchor_key)` for a stable render.
    pub cards: Vec<WhiteboardCard>,
    /// Every stored edge whose endpoints both resolve, ordered by endpoints.
    pub edges: Vec<WhiteboardEdge>,
    /// Anchor keys that no longer match any section. They are kept in storage
    /// (the section may come back) but must not be rendered.
    pub orphans: Vec<String>,
}

/* -------------------------------------------------------------------------- */
/* Reading                                                                     */
/* -------------------------------------------------------------------------- */

/// Does the note row exist? (Not filtered on `deleted`: a trashed note may still
/// be read through `restore`.)
fn ensure_note(conn: &Connection, note_id: i64) -> WhiteboardResult<()> {
    let found: Option<i64> = conn
        .query_row("SELECT id FROM nodes WHERE id = ?1", [note_id], |row| {
            row.get(0)
        })
        .ok();
    match found {
        Some(_) => Ok(()),
        None => Err(WhiteboardError::NotFound(format!("note {note_id}"))),
    }
}

/// Reconstruct the note's Markdown by joining its blocks' content in read order.
///
/// The editor's real save path stores the whole body as one paragraph block, so
/// this is normally the identity; a note edited elsewhere (a multi-block note)
/// joins the blocks the same way the exporter does.
fn note_markdown(conn: &Connection, note_id: i64) -> WhiteboardResult<String> {
    let mut stmt = conn.prepare(
        "SELECT content FROM blocks WHERE node_id = ?1 \
         ORDER BY (parent_block_id IS NOT NULL), sort, id",
    )?;
    let rows = stmt.query_map([note_id], |row| row.get::<_, String>(0))?;
    let parts = rows.collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(parts.join("\n"))
}

/// The anchor keys of the note's current sections, for orphan detection.
fn section_anchors(conn: &Connection, note_id: i64) -> WhiteboardResult<HashSet<String>> {
    let markdown = note_markdown(conn, note_id)?;
    Ok(sections_of(&markdown)
        .into_iter()
        .map(|section| section.anchor)
        .collect())
}

/// Read the stored viewport, or the default when the note has none.
pub fn get_viewport(conn: &Connection, note_id: i64) -> WhiteboardResult<WhiteboardViewport> {
    let viewport = conn
        .query_row(
            "SELECT zoom, pan_x, pan_y FROM whiteboard_layouts WHERE note_id = ?1",
            [note_id],
            |row| {
                Ok(WhiteboardViewport {
                    zoom: row.get(0)?,
                    pan_x: row.get(1)?,
                    pan_y: row.get(2)?,
                })
            },
        )
        .ok();
    Ok(viewport.unwrap_or_default())
}

/// Read every stored card of a note, ordered by position then anchor.
pub fn list_cards(conn: &Connection, note_id: i64) -> WhiteboardResult<Vec<WhiteboardCard>> {
    let mut stmt = conn.prepare(
        "SELECT anchor_key, x, y, width, height FROM whiteboard_cards \
         WHERE note_id = ?1 ORDER BY y, x, anchor_key",
    )?;
    let rows = stmt.query_map([note_id], |row| {
        Ok(WhiteboardCard {
            anchor_key: row.get(0)?,
            x: row.get(1)?,
            y: row.get(2)?,
            width: row.get(3)?,
            height: row.get(4)?,
        })
    })?;
    Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
}

/// Read every stored edge of a note, ordered by endpoints.
pub fn list_edges(conn: &Connection, note_id: i64) -> WhiteboardResult<Vec<WhiteboardEdge>> {
    let mut stmt = conn.prepare(
        "SELECT from_anchor, to_anchor, label FROM whiteboard_edges \
         WHERE note_id = ?1 ORDER BY from_anchor, to_anchor",
    )?;
    let rows = stmt.query_map([note_id], |row| {
        Ok(WhiteboardEdge {
            from_anchor: row.get(0)?,
            to_anchor: row.get(1)?,
            label: row.get(2)?,
        })
    })?;
    Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
}

/// Load the whole whiteboard state of a note in one call.
///
/// `orphans` lists stored cards whose anchor no longer matches a current
/// section; edges that touch a missing section are filtered out of `edges`
/// because they can no longer be drawn (they stay in storage with the card, so
/// the section reappearing brings the pair back). A note without any stored
/// state yields the default viewport and empty collections rather than an
/// error, which lets the view open a note it has never seen.
pub fn load_layout(conn: &Connection, note_id: i64) -> WhiteboardResult<WhiteboardLayout> {
    ensure_note(conn, note_id)?;
    let viewport = get_viewport(conn, note_id)?;
    let live = section_anchors(conn, note_id)?;
    let mut cards = Vec::new();
    let mut orphans = Vec::new();
    for card in list_cards(conn, note_id)? {
        if live.contains(&card.anchor_key) {
            cards.push(card);
        } else {
            orphans.push(card.anchor_key);
        }
    }
    orphans.sort();
    let edges = list_edges(conn, note_id)?
        .into_iter()
        .filter(|edge| live.contains(&edge.from_anchor) && live.contains(&edge.to_anchor))
        .collect();
    Ok(WhiteboardLayout {
        viewport,
        cards,
        edges,
        orphans,
    })
}

/* -------------------------------------------------------------------------- */
/* Writing                                                                     */
/* -------------------------------------------------------------------------- */

/// Save the viewport (zoom + pan) of a note, upserting the layout row.
pub fn save_viewport(
    conn: &Connection,
    note_id: i64,
    viewport: WhiteboardViewport,
) -> WhiteboardResult<()> {
    ensure_note(conn, note_id)?;
    if !viewport.is_valid() {
        return Err(WhiteboardError::Invalid(
            "viewport zoom must be positive and pan finite".into(),
        ));
    }
    conn.execute(
        "INSERT INTO whiteboard_layouts (note_id, zoom, pan_x, pan_y) \
         VALUES (?1, ?2, ?3, ?4) \
         ON CONFLICT(note_id) DO UPDATE SET \
             zoom = excluded.zoom, \
             pan_x = excluded.pan_x, \
             pan_y = excluded.pan_y, \
             updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')",
        params![note_id, viewport.zoom, viewport.pan_x, viewport.pan_y],
    )?;
    Ok(())
}

/// Upsert a single card's placement.
pub fn upsert_card(
    conn: &Connection,
    note_id: i64,
    card: &WhiteboardCard,
) -> WhiteboardResult<()> {
    ensure_note(conn, note_id)?;
    card.validate()?;
    conn.execute(
        "INSERT INTO whiteboard_cards (note_id, anchor_key, x, y, width, height) \
         VALUES (?1, ?2, ?3, ?4, ?5, ?6) \
         ON CONFLICT(note_id, anchor_key) DO UPDATE SET \
             x = excluded.x, y = excluded.y, \
             width = excluded.width, height = excluded.height, \
             updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')",
        params![
            note_id,
            card.anchor_key,
            card.x,
            card.y,
            card.width,
            card.height
        ],
    )?;
    Ok(())
}

/// Batch-save card placements in one transaction.
///
/// This is the debounced drag path: every card the user moved in a gesture is
/// written once when the gesture settles. Validation happens before any row is
/// touched, so an invalid card leaves the stored layout untouched.
pub fn save_cards(
    conn: &Connection,
    note_id: i64,
    cards: &[WhiteboardCard],
) -> WhiteboardResult<()> {
    ensure_note(conn, note_id)?;
    for card in cards {
        card.validate()?;
    }
    unique_anchors(cards.iter().map(|card| card.anchor_key.as_str()))?;

    let tx = conn.unchecked_transaction()?;
    for card in cards {
        tx.execute(
            "INSERT INTO whiteboard_cards (note_id, anchor_key, x, y, width, height) \
             VALUES (?1, ?2, ?3, ?4, ?5, ?6) \
             ON CONFLICT(note_id, anchor_key) DO UPDATE SET \
                 x = excluded.x, y = excluded.y, \
                 width = excluded.width, height = excluded.height, \
                 updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')",
            params![
                note_id,
                card.anchor_key,
                card.x,
                card.y,
                card.width,
                card.height
            ],
        )?;
    }
    tx.commit()?;
    Ok(())
}

/// Reject a batch that names the same anchor twice.
fn unique_anchors<'a>(anchors: impl Iterator<Item = &'a str>) -> WhiteboardResult<usize> {
    let mut seen = HashSet::new();
    for anchor in anchors {
        if !seen.insert(anchor) {
            return Err(WhiteboardError::Invalid(format!(
                "duplicate anchor `{anchor}` in one card batch"
            )));
        }
    }
    Ok(seen.len())
}

/// Draw an edge between two sections.
///
/// A self-link is [`WhiteboardError::Invalid`]; a repeat of an identical edge is
/// an upsert that only refreshes the label, so the UI can call this idempotently.
pub fn add_edge(conn: &Connection, note_id: i64, edge: &WhiteboardEdge) -> WhiteboardResult<()> {
    ensure_note(conn, note_id)?;
    edge.validate()?;
    conn.execute(
        "INSERT INTO whiteboard_edges (note_id, from_anchor, to_anchor, label) \
         VALUES (?1, ?2, ?3, ?4) \
         ON CONFLICT(note_id, from_anchor, to_anchor) DO UPDATE SET label = excluded.label",
        params![note_id, edge.from_anchor, edge.to_anchor, edge.label],
    )?;
    Ok(())
}

/// Remove one edge. Returns whether a row was deleted.
pub fn remove_edge(
    conn: &Connection,
    note_id: i64,
    from_anchor: &str,
    to_anchor: &str,
) -> WhiteboardResult<bool> {
    let changed = conn.execute(
        "DELETE FROM whiteboard_edges WHERE note_id = ?1 AND from_anchor = ?2 AND to_anchor = ?3",
        params![note_id, from_anchor, to_anchor],
    )?;
    Ok(changed > 0)
}

/// Delete one card and every edge that touched it.
///
/// Returns the number of edge rows removed alongside the card. This is the
/// section-deleted path: the anchor is gone from the note, so its card and any
/// line drawn to it can no longer be displayed.
pub fn delete_card(conn: &Connection, note_id: i64, anchor_key: &str) -> WhiteboardResult<usize> {
    let tx = conn.unchecked_transaction()?;
    tx.execute(
        "DELETE FROM whiteboard_cards WHERE note_id = ?1 AND anchor_key = ?2",
        params![note_id, anchor_key],
    )?;
    let edges = delete_edges_touching(&tx, note_id, anchor_key)?;
    tx.commit()?;
    Ok(edges)
}

/// Remove every edge with `anchor_key` at either endpoint.
///
/// Takes a plain [`Connection`] (a [`rusqlite::Transaction`] derefs to one) so
/// it can run inside [`delete_card`]'s or [`prune`]'s transaction.
pub fn delete_edges_touching(
    conn: &Connection,
    note_id: i64,
    anchor_key: &str,
) -> WhiteboardResult<usize> {
    let changed = conn.execute(
        "DELETE FROM whiteboard_edges \
         WHERE note_id = ?1 AND (from_anchor = ?2 OR to_anchor = ?2)",
        params![note_id, anchor_key],
    )?;
    Ok(changed)
}

/// Drop every stored card (and its edges) whose section no longer exists.
///
/// Returns the anchors pruned. This is the explicit "clean orphan layout"
/// action; [`load_layout`] keeps orphans otherwise so a returning section
/// restores them.
pub fn prune(conn: &Connection, note_id: i64) -> WhiteboardResult<Vec<String>> {
    ensure_note(conn, note_id)?;
    let live = section_anchors(conn, note_id)?;
    let stored = list_cards(conn, note_id)?;
    let stale: Vec<String> = stored
        .into_iter()
        .map(|card| card.anchor_key)
        .filter(|anchor| !live.contains(anchor))
        .collect();
    if stale.is_empty() {
        return Ok(stale);
    }
    let tx = conn.unchecked_transaction()?;
    for anchor in &stale {
        tx.execute(
            "DELETE FROM whiteboard_cards WHERE note_id = ?1 AND anchor_key = ?2",
            params![note_id, anchor],
        )?;
        delete_edges_touching(&tx, note_id, anchor)?;
    }
    tx.commit()?;
    Ok(stale)
}

/// Replace a note's whole card set (used when a layout is regenerated).
///
/// Edges are pruned to the surviving anchors; the viewport is untouched.
pub fn replace_cards(
    conn: &Connection,
    note_id: i64,
    cards: &[WhiteboardCard],
) -> WhiteboardResult<()> {
    ensure_note(conn, note_id)?;
    for card in cards {
        card.validate()?;
    }
    unique_anchors(cards.iter().map(|card| card.anchor_key.as_str()))?;
    let tx = conn.unchecked_transaction()?;
    tx.execute("DELETE FROM whiteboard_cards WHERE note_id = ?1", [note_id])?;
    for card in cards {
        tx.execute(
            "INSERT INTO whiteboard_cards (note_id, anchor_key, x, y, width, height) \
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![
                note_id,
                card.anchor_key,
                card.x,
                card.y,
                card.width,
                card.height
            ],
        )?;
    }
    let keep: HashSet<&str> = cards.iter().map(|card| card.anchor_key.as_str()).collect();
    let doomed: Vec<(String, String)> = {
        let mut edges =
            tx.prepare("SELECT from_anchor, to_anchor FROM whiteboard_edges WHERE note_id = ?1")?;
        let rows = edges
            .query_map([note_id], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        rows.into_iter()
            .filter(|(from, to)| !keep.contains(from.as_str()) || !keep.contains(to.as_str()))
            .collect()
    };
    for (from, to) in doomed {
        tx.execute(
            "DELETE FROM whiteboard_edges WHERE note_id = ?1 AND from_anchor = ?2 AND to_anchor = ?3",
            params![note_id, from, to],
        )?;
    }
    tx.commit()?;
    Ok(())
}

/// Forget everything stored for a note (layout, cards and edges).
///
/// The cascade from `nodes` already removes the rows when the note row itself is
/// deleted; this is the explicit "reset layout" path, which keeps the note.
pub fn clear_layout(conn: &Connection, note_id: i64) -> WhiteboardResult<()> {
    let tx = conn.unchecked_transaction()?;
    tx.execute("DELETE FROM whiteboard_edges WHERE note_id = ?1", [note_id])?;
    tx.execute("DELETE FROM whiteboard_cards WHERE note_id = ?1", [note_id])?;
    tx.execute("DELETE FROM whiteboard_layouts WHERE note_id = ?1", [note_id])?;
    tx.commit()?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn card_size_must_be_positive() {
        let mut card = WhiteboardCard::new("a", 0.0, 0.0);
        assert!(card.validate().is_ok());
        card.width = 0.0;
        assert!(card.validate().is_err());
        card.width = 10.0;
        card.x = f64::NAN;
        assert!(card.validate().is_err());
    }

    #[test]
    fn an_edge_cannot_link_a_section_to_itself() {
        assert!(WhiteboardEdge::new("a", "b").is_valid());
        assert!(!WhiteboardEdge::new("a", "a").is_valid());
        assert!(!WhiteboardEdge::new("a", "  ").is_valid());
        assert!(WhiteboardEdge::new("a", "a").validate().is_err());
    }

    #[test]
    fn viewport_defaults_are_valid() {
        let viewport = WhiteboardViewport::default();
        assert!(viewport.is_valid());
        assert_eq!(viewport.zoom, 1.0);
        assert!(!WhiteboardViewport { zoom: 0.0, ..viewport }.is_valid());
    }

    #[test]
    fn empty_document_has_one_body_section() {
        let sections = sections_of("");
        assert_eq!(sections.len(), 1);
        assert_eq!(sections[0].anchor, BODY_ANCHOR);
        assert_eq!(sections[0].title, "正文");
        assert_eq!(sections[0].level, 0);
    }
}
