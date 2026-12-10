//! Tauri commands for the whiteboard layout (N35 rework).
//!
//! Thin wrappers over [`znotes_core::db::whiteboard`]. A whiteboard is a *view*
//! of one note; the Markdown body stays the single source of truth, and these
//! commands only read and write the presentation state (card coordinates,
//! edges, the camera) keyed by a *section anchor* derived from that body.
//!
//! The wire types are declared here (rather than reusing the core row structs)
//! because they need `specta::Type` for binding generation, which the Tauri-free
//! core crate must not depend on.

use serde::{Deserialize, Serialize};
use specta::Type;

use znotes_core::db::whiteboard::{
    self as core_whiteboard, WhiteboardCard, WhiteboardEdge, WhiteboardError, WhiteboardLayout,
    WhiteboardViewport,
};
use znotes_core::db::{open_db, DbError};

use super::{AppError, ErrorCode};

/* -------------------------------------------------------------------------- */
/* Wire types                                                                  */
/* -------------------------------------------------------------------------- */

/// The camera of a note's whiteboard: zoom plus the pan offset in world units.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize, Type)]
pub struct WhiteboardViewportDto {
    pub zoom: f64,
    pub pan_x: f64,
    pub pan_y: f64,
}

impl From<WhiteboardViewport> for WhiteboardViewportDto {
    fn from(viewport: WhiteboardViewport) -> Self {
        Self {
            zoom: viewport.zoom,
            pan_x: viewport.pan_x,
            pan_y: viewport.pan_y,
        }
    }
}

impl From<WhiteboardViewportDto> for WhiteboardViewport {
    fn from(viewport: WhiteboardViewportDto) -> Self {
        Self {
            zoom: viewport.zoom,
            pan_x: viewport.pan_x,
            pan_y: viewport.pan_y,
        }
    }
}

/// One placed section card: its anchor key and canvas rectangle.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Type)]
pub struct WhiteboardCardDto {
    /// Stable section anchor (the frontend's `sectionsOf`).
    pub anchor_key: String,
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

impl From<WhiteboardCard> for WhiteboardCardDto {
    fn from(card: WhiteboardCard) -> Self {
        Self {
            anchor_key: card.anchor_key,
            x: card.x,
            y: card.y,
            width: card.width,
            height: card.height,
        }
    }
}

impl From<WhiteboardCardDto> for WhiteboardCard {
    fn from(card: WhiteboardCardDto) -> Self {
        Self {
            anchor_key: card.anchor_key,
            x: card.x,
            y: card.y,
            width: card.width,
            height: card.height,
        }
    }
}

/// One directed visual link between two section cards.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
pub struct WhiteboardEdgeDto {
    pub from_anchor: String,
    pub to_anchor: String,
    pub label: Option<String>,
}

impl From<WhiteboardEdge> for WhiteboardEdgeDto {
    fn from(edge: WhiteboardEdge) -> Self {
        Self {
            from_anchor: edge.from_anchor,
            to_anchor: edge.to_anchor,
            label: edge.label,
        }
    }
}

impl From<WhiteboardEdgeDto> for WhiteboardEdge {
    fn from(edge: WhiteboardEdgeDto) -> Self {
        Self {
            from_anchor: edge.from_anchor,
            to_anchor: edge.to_anchor,
            label: edge.label,
        }
    }
}

/// One note's full whiteboard state as the view reads it once.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Type)]
pub struct WhiteboardLayoutDto {
    pub viewport: WhiteboardViewportDto,
    pub cards: Vec<WhiteboardCardDto>,
    pub edges: Vec<WhiteboardEdgeDto>,
    /// Anchor keys whose section no longer exists (kept but not rendered).
    pub orphans: Vec<String>,
}

impl From<WhiteboardLayout> for WhiteboardLayoutDto {
    fn from(layout: WhiteboardLayout) -> Self {
        Self {
            viewport: layout.viewport.into(),
            cards: layout.cards.into_iter().map(Into::into).collect(),
            edges: layout.edges.into_iter().map(Into::into).collect(),
            orphans: layout.orphans,
        }
    }
}

/* -------------------------------------------------------------------------- */
/* Error mapping                                                               */
/* -------------------------------------------------------------------------- */

fn map_whiteboard_error(error: WhiteboardError) -> AppError {
    match error {
        WhiteboardError::Invalid(message) => AppError::new(ErrorCode::InvalidQuery, message),
        WhiteboardError::NotFound(what) => AppError::new(ErrorCode::NotFound, format!("{what} not found")),
        WhiteboardError::Sqlite(error) => {
            AppError::with_detail(ErrorCode::Internal, "database error", error.to_string())
        }
        WhiteboardError::Db(error) => map_open_error(error),
    }
}

fn map_open_error(error: DbError) -> AppError {
    AppError::with_detail(
        ErrorCode::Io,
        "failed to open the index database",
        error.to_string(),
    )
}

/* -------------------------------------------------------------------------- */
/* Commands                                                                    */
/* -------------------------------------------------------------------------- */

/// Read a note's stored whiteboard layout (viewport, cards, edges, orphans).
#[tauri::command]
pub fn whiteboard_layout(db_path: String, note_id: i32) -> Result<WhiteboardLayoutDto, AppError> {
    let conn = open_db(&db_path).map_err(map_open_error)?;
    let layout = core_whiteboard::load_layout(&conn, i64::from(note_id))
        .map_err(map_whiteboard_error)?;
    Ok(layout.into())
}

/// Batch-save card placements (one call per settled drag gesture).
#[tauri::command]
pub fn save_whiteboard_cards(
    db_path: String,
    note_id: i32,
    cards: Vec<WhiteboardCardDto>,
) -> Result<(), AppError> {
    let conn = open_db(&db_path).map_err(map_open_error)?;
    let cards: Vec<WhiteboardCard> = cards.into_iter().map(Into::into).collect();
    core_whiteboard::save_cards(&conn, i64::from(note_id), &cards)
        .map_err(map_whiteboard_error)
}

/// Save the camera (zoom + pan) of a note.
#[tauri::command]
pub fn save_whiteboard_viewport(
    db_path: String,
    note_id: i32,
    viewport: WhiteboardViewportDto,
) -> Result<(), AppError> {
    let conn = open_db(&db_path).map_err(map_open_error)?;
    core_whiteboard::save_viewport(&conn, i64::from(note_id), viewport.into())
        .map_err(map_whiteboard_error)
}

/// Draw (or re-label) an edge between two section cards.
#[tauri::command]
pub fn add_whiteboard_edge(
    db_path: String,
    note_id: i32,
    edge: WhiteboardEdgeDto,
) -> Result<(), AppError> {
    let conn = open_db(&db_path).map_err(map_open_error)?;
    core_whiteboard::add_edge(&conn, i64::from(note_id), &edge.into())
        .map_err(map_whiteboard_error)
}

/// Remove an edge. Returns whether a row was deleted.
#[tauri::command]
pub fn remove_whiteboard_edge(
    db_path: String,
    note_id: i32,
    from_anchor: String,
    to_anchor: String,
) -> Result<bool, AppError> {
    let conn = open_db(&db_path).map_err(map_open_error)?;
    core_whiteboard::remove_edge(&conn, i64::from(note_id), &from_anchor, &to_anchor)
        .map_err(map_whiteboard_error)
}

/// Drop every stored card whose section no longer exists (explicit cleanup).
///
/// Returns the pruned anchor keys. `whiteboard_layout` keeps orphans otherwise
/// so a returning section restores its card.
#[tauri::command]
pub fn prune_whiteboard_orphans(db_path: String, note_id: i32) -> Result<Vec<String>, AppError> {
    let conn = open_db(&db_path).map_err(map_open_error)?;
    core_whiteboard::prune(&conn, i64::from(note_id)).map_err(map_whiteboard_error)
}
