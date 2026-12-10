//! Whiteboard layout storage (N35).
//!
//! A whiteboard is a *view* of one note, not a second document. The Markdown
//! body owned by the editor stays the single source of truth; what this module
//! persists is presentation state that Markdown cannot express:
//!
//! * where each block's card sits on the canvas (world-space `x`/`y` plus the
//!   card's `width`/`height`),
//! * the visual links the user drew between two cards,
//! * the viewport (zoom + pan) the note was last left at.
//!
//! Tables come from migration 4 ([`super::schema::SCHEMA_V4`]). Nothing here
//! introduces a file format: the state is derived data in the same SQLite index
//! database as everything else, and losing it only loses card placement.
//!
//! Identity is the block's stable `uid`
//! ---------------------------------------------------------------------------
//! A note save is a wholesale block replace ([`super::block::replace_blocks`]),
//! which deletes every `blocks` row and re-inserts it under a new rowid. Only
//! `uid` survives, so cards and edges are keyed by `(note_id, block_uid)` and
//! never by a rowid. A card whose uid no longer exists in the note is *stale*:
//! [`load_layout`] reports it in [`WhiteboardLayout::orphans`] and leaves the
//! row alone (a block can come back, e.g. an undone delete), while
//! [`replace_cards`] and [`prune`] can drop it for good.
//!
//! Cascade behaviour
//! -----------------
//! All three tables reference `nodes(id) ON DELETE CASCADE`, so deleting a note
//! (or a subtree above it) leaves no whiteboard rows behind. Edge cleanup when
//! two blocks exist but one card is removed is [`delete_edges_touching`]; the
//! foreign key cannot express that because an edge references two uids.

use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};
use thiserror::Error;

use super::DbError;

/// Errors raised by whiteboard operations.
#[derive(Debug, Error)]
pub enum WhiteboardError {
    /// The caller supplied something the contract does not allow (a self-link,
    /// an empty block uid, a non-finite coordinate, a duplicate card).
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

/// One placed card: a block's stable uid and its canvas rectangle.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct WhiteboardCard {
    pub block_uid: String,
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

impl WhiteboardCard {
    /// A card at `(x, y)` with the default card size (the editor's initial box).
    pub fn new(block_uid: impl Into<String>, x: f64, y: f64) -> Self {
        Self {
            block_uid: block_uid.into(),
            x,
            y,
            width: DEFAULT_CARD_WIDTH,
            height: DEFAULT_CARD_HEIGHT,
        }
    }

    /// A card with an explicit size.
    pub fn sized(block_uid: impl Into<String>, x: f64, y: f64, width: f64, height: f64) -> Self {
        Self {
            block_uid: block_uid.into(),
            x,
            y,
            width,
            height,
        }
    }

    fn validate(&self) -> WhiteboardResult<()> {
        if self.block_uid.trim().is_empty() {
            return Err(WhiteboardError::Invalid(
                "block uid must not be empty".into(),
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

/// Default card size a newly placed block gets before the user resizes it.
pub const DEFAULT_CARD_WIDTH: f64 = 260.0;
/// Default card height (see [`DEFAULT_CARD_WIDTH`]).
pub const DEFAULT_CARD_HEIGHT: f64 = 120.0;

/// One directed visual link between two cards.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WhiteboardEdge {
    pub from_uid: String,
    pub to_uid: String,
    /// Optional caption drawn on the edge.
    pub label: Option<String>,
}

impl WhiteboardEdge {
    /// An unlabelled edge.
    pub fn new(from_uid: impl Into<String>, to_uid: impl Into<String>) -> Self {
        Self {
            from_uid: from_uid.into(),
            to_uid: to_uid.into(),
            label: None,
        }
    }

    /// Whether this edge is structurally allowed: both endpoints named, and not
    /// the same block (a self-link is always rejected).
    pub fn is_valid(&self) -> bool {
        let from = self.from_uid.trim();
        let to = self.to_uid.trim();
        !from.is_empty() && !to.is_empty() && from != to
    }

    fn validate(&self) -> WhiteboardResult<()> {
        if self.from_uid.trim().is_empty() || self.to_uid.trim().is_empty() {
            return Err(WhiteboardError::Invalid(
                "edge endpoints must not be empty".into(),
            ));
        }
        if self.from_uid.trim() == self.to_uid.trim() {
            return Err(WhiteboardError::Invalid(
                "an edge cannot connect a block to itself".into(),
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
    /// Every stored card, ordered by `(y, x, block_uid)` for a stable render.
    pub cards: Vec<WhiteboardCard>,
    /// Every stored edge, ordered by `(from_uid, to_uid)`.
    pub edges: Vec<WhiteboardEdge>,
    /// Card uids that no longer exist among the note's blocks. They are kept in
    /// storage (a block may be restored by an undo) but must not be rendered.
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

/// The uids of the note's stored blocks, for orphan detection.
fn block_uids(conn: &Connection, note_id: i64) -> WhiteboardResult<Vec<String>> {
    let mut stmt = conn.prepare("SELECT uid FROM blocks WHERE node_id = ?1 ORDER BY sort, id")?;
    let rows = stmt.query_map([note_id], |row| row.get::<_, String>(0))?;
    Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
}

/// Read the stored viewport, or the default when the note has none.
pub fn get_viewport(
    conn: &Connection,
    note_id: i64,
) -> WhiteboardResult<WhiteboardViewport> {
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

/// Read every card of a note, ordered by position then uid.
pub fn list_cards(conn: &Connection, note_id: i64) -> WhiteboardResult<Vec<WhiteboardCard>> {
    let mut stmt = conn.prepare(
        "SELECT block_uid, x, y, width, height FROM whiteboard_cards \
         WHERE note_id = ?1 ORDER BY y, x, block_uid",
    )?;
    let rows = stmt.query_map([note_id], |row| {
        Ok(WhiteboardCard {
            block_uid: row.get(0)?,
            x: row.get(1)?,
            y: row.get(2)?,
            width: row.get(3)?,
            height: row.get(4)?,
        })
    })?;
    Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
}

/// Read every edge of a note, ordered by endpoints.
pub fn list_edges(conn: &Connection, note_id: i64) -> WhiteboardResult<Vec<WhiteboardEdge>> {
    let mut stmt = conn.prepare(
        "SELECT from_uid, to_uid, label FROM whiteboard_edges \
         WHERE note_id = ?1 ORDER BY from_uid, to_uid",
    )?;
    let rows = stmt.query_map([note_id], |row| {
        Ok(WhiteboardEdge {
            from_uid: row.get(0)?,
            to_uid: row.get(1)?,
            label: row.get(2)?,
        })
    })?;
    Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
}

/// Load the whole whiteboard state of a note in one call.
///
/// `orphans` lists stored cards whose block uid is no longer among the note's
/// blocks; edges that touch a missing block are filtered out of `edges` because
/// they can no longer be drawn (they stay in storage with the card, so an undo
/// brings the pair back). A note without any stored state yields the default
/// viewport and empty collections rather than an error, which lets the view open
/// a note it has never seen.
pub fn load_layout(conn: &Connection, note_id: i64) -> WhiteboardResult<WhiteboardLayout> {
    ensure_note(conn, note_id)?;
    let viewport = get_viewport(conn, note_id)?;
    let existing: std::collections::HashSet<String> =
        block_uids(conn, note_id)?.into_iter().collect();
    let mut cards = Vec::new();
    let mut orphans = Vec::new();
    for card in list_cards(conn, note_id)? {
        if existing.contains(&card.block_uid) {
            cards.push(card);
        } else {
            orphans.push(card.block_uid);
        }
    }
    orphans.sort();
    let edges = list_edges(conn, note_id)?
        .into_iter()
        .filter(|edge| {
            existing.contains(&edge.from_uid) && existing.contains(&edge.to_uid)
        })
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
        "INSERT INTO whiteboard_cards (note_id, block_uid, x, y, width, height) \
         VALUES (?1, ?2, ?3, ?4, ?5, ?6) \
         ON CONFLICT(note_id, block_uid) DO UPDATE SET \
             x = excluded.x, y = excluded.y, \
             width = excluded.width, height = excluded.height, \
             updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')",
        params![
            note_id,
            card.block_uid,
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
    let seen = unique_uids(cards.iter().map(|card| card.block_uid.as_str()))?;
    debug_assert_eq!(seen, cards.len());

    let tx = conn.unchecked_transaction()?;
    for card in cards {
        tx.execute(
            "INSERT INTO whiteboard_cards (note_id, block_uid, x, y, width, height) \
             VALUES (?1, ?2, ?3, ?4, ?5, ?6) \
             ON CONFLICT(note_id, block_uid) DO UPDATE SET \
                 x = excluded.x, y = excluded.y, \
                 width = excluded.width, height = excluded.height, \
                 updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')",
            params![
                note_id,
                card.block_uid,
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

/// Reject a batch that names the same block uid twice.
fn unique_uids<'a>(uids: impl Iterator<Item = &'a str>) -> WhiteboardResult<usize> {
    let mut seen = std::collections::HashSet::new();
    for uid in uids {
        if !seen.insert(uid) {
            return Err(WhiteboardError::Invalid(format!(
                "duplicate block uid `{uid}` in one card batch"
            )));
        }
    }
    Ok(seen.len())
}

/// Draw an edge between two blocks.
///
/// A self-link is [`WhiteboardError::Invalid`]; a repeat of an identical edge is
/// an upsert that only refreshes the label, so the UI can call this idempotently.
pub fn add_edge(conn: &Connection, note_id: i64, edge: &WhiteboardEdge) -> WhiteboardResult<()> {
    ensure_note(conn, note_id)?;
    edge.validate()?;
    conn.execute(
        "INSERT INTO whiteboard_edges (note_id, from_uid, to_uid, label) \
         VALUES (?1, ?2, ?3, ?4) \
         ON CONFLICT(note_id, from_uid, to_uid) DO UPDATE SET label = excluded.label",
        params![note_id, edge.from_uid, edge.to_uid, edge.label],
    )?;
    Ok(())
}

/// Remove one edge. Returns whether a row was deleted.
pub fn remove_edge(
    conn: &Connection,
    note_id: i64,
    from_uid: &str,
    to_uid: &str,
) -> WhiteboardResult<bool> {
    let changed = conn.execute(
        "DELETE FROM whiteboard_edges WHERE note_id = ?1 AND from_uid = ?2 AND to_uid = ?3",
        params![note_id, from_uid, to_uid],
    )?;
    Ok(changed > 0)
}

/// Delete one card and every edge that touched it.
///
/// Returns the number of edge rows removed alongside the card. This is the
/// block-deleted path: the block uid is gone from the note, so its card and any
/// line drawn to it can no longer be displayed.
pub fn delete_card(conn: &Connection, note_id: i64, block_uid: &str) -> WhiteboardResult<usize> {
    let tx = conn.unchecked_transaction()?;
    tx.execute(
        "DELETE FROM whiteboard_cards WHERE note_id = ?1 AND block_uid = ?2",
        params![note_id, block_uid],
    )?;
    let edges = delete_edges_touching(&tx, note_id, block_uid)?;
    tx.commit()?;
    Ok(edges)
}

/// Remove every edge with `block_uid` at either endpoint.
///
/// Takes a plain [`Connection`] (a [`rusqlite::Transaction`] derefs to one) so
/// it can run inside [`delete_card`]'s or [`prune`]'s transaction.
pub fn delete_edges_touching(
    conn: &Connection,
    note_id: i64,
    block_uid: &str,
) -> WhiteboardResult<usize> {
    let changed = conn.execute(
        "DELETE FROM whiteboard_edges \
         WHERE note_id = ?1 AND (from_uid = ?2 OR to_uid = ?2)",
        params![note_id, block_uid],
    )?;
    Ok(changed)
}

/// Drop every stored card (and its edges) whose block no longer exists.
///
/// Returns the uids pruned. The view calls this after a note save that removed
/// blocks, so the derived state does not grow without bound. Edges whose endpoints
/// both still exist are never touched here.
pub fn prune(conn: &Connection, note_id: i64) -> WhiteboardResult<Vec<String>> {
    ensure_note(conn, note_id)?;
    let existing: std::collections::HashSet<String> =
        block_uids(conn, note_id)?.into_iter().collect();
    let stored = list_cards(conn, note_id)?;
    let stale: Vec<String> = stored
        .into_iter()
        .map(|card| card.block_uid)
        .filter(|uid| !existing.contains(uid))
        .collect();
    if stale.is_empty() {
        return Ok(stale);
    }
    let tx = conn.unchecked_transaction()?;
    for uid in &stale {
        tx.execute(
            "DELETE FROM whiteboard_cards WHERE note_id = ?1 AND block_uid = ?2",
            params![note_id, uid],
        )?;
        delete_edges_touching(&tx, note_id, uid)?;
    }
    tx.commit()?;
    Ok(stale)
}

/// Replace a note's whole card set (used when a layout is regenerated).
///
/// Edges are pruned to the surviving uids; the viewport is untouched.
pub fn replace_cards(
    conn: &Connection,
    note_id: i64,
    cards: &[WhiteboardCard],
) -> WhiteboardResult<()> {
    ensure_note(conn, note_id)?;
    for card in cards {
        card.validate()?;
    }
    unique_uids(cards.iter().map(|card| card.block_uid.as_str()))?;
    let tx = conn.unchecked_transaction()?;
    tx.execute("DELETE FROM whiteboard_cards WHERE note_id = ?1", [note_id])?;
    for card in cards {
        tx.execute(
            "INSERT INTO whiteboard_cards (note_id, block_uid, x, y, width, height) \
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![
                note_id,
                card.block_uid,
                card.x,
                card.y,
                card.width,
                card.height
            ],
        )?;
    }
    let keep: std::collections::HashSet<&str> =
        cards.iter().map(|card| card.block_uid.as_str()).collect();
    let doomed: Vec<(String, String)> = {
        let mut edges = tx.prepare(
            "SELECT from_uid, to_uid FROM whiteboard_edges WHERE note_id = ?1",
        )?;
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
            "DELETE FROM whiteboard_edges WHERE note_id = ?1 AND from_uid = ?2 AND to_uid = ?3",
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
    fn an_edge_cannot_link_a_block_to_itself() {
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
}
