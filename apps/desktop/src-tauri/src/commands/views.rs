//! Tauri commands for property (attribute) definitions, saved views, and view
//! queries.
//!
//! These commands are thin wrappers over `znotes_core::db::view`. Each receives
//! the active vault's index database path from the frontend, opens it, runs the
//! core operation, and translates [`view::ViewError`] onto the shared
//! [`AppError`] contract so the UI can branch on stable error codes.
//!
//! The wire types (`ViewDto`, `ViewInputDto`, `ViewQueryDto`, …) are declared
//! here — rather than reusing the `znotes-core` row structs directly — because
//! they need `specta::Type` for binding generation, which the Tauri-free core
//! crate must not depend on.

use serde::{Deserialize, Serialize};
use specta::Type;

use znotes_core::db::view::{self as core_view, ViewAttrValue, ViewQueryResult, ViewRow, ViewError};
use znotes_core::db::{open_db, Attribute, DbError, Node, View};

use super::{AppError, ErrorCode};

/* -------------------------------------------------------------------------- */
/* Wire types                                                                  */
/* -------------------------------------------------------------------------- */

/// A saved-view definition.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
pub struct ViewDto {
    pub id: i32,
    pub uid: String,
    pub name: String,
    /// One of `table`, `board`, `calendar`, `list`.
    pub view_type: String,
    /// JSON filter document.
    pub filter: String,
    /// JSON sort document.
    pub sort: String,
    /// JSON grouping document.
    pub group_by: String,
    pub created_at: String,
    pub updated_at: String,
}

impl From<View> for ViewDto {
    fn from(view: View) -> Self {
        Self {
            id: view.id as i32,
            uid: view.uid,
            name: view.name,
            view_type: view.view_type,
            filter: view.filter,
            sort: view.sort,
            group_by: view.group_by,
            created_at: view.created_at,
            updated_at: view.updated_at,
        }
    }
}

/// Input for creating or updating a view. Omitted JSON documents fall back to
/// the empty defaults (`{}` / `[]` / `{}`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
pub struct ViewInputDto {
    pub name: String,
    pub view_type: String,
    #[serde(default)]
    pub filter: Option<String>,
    #[serde(default)]
    pub sort: Option<String>,
    #[serde(default)]
    pub group_by: Option<String>,
}

impl From<&ViewInputDto> for core_view::ViewInput {
    fn from(dto: &ViewInputDto) -> Self {
        Self {
            name: dto.name.clone(),
            view_type: dto.view_type.clone(),
            filter: dto.filter.clone(),
            sort: dto.sort.clone(),
            group_by: dto.group_by.clone(),
        }
    }
}

/// An attribute (property) definition.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
pub struct AttributeDto {
    pub id: i32,
    pub uid: String,
    pub name: String,
    /// One of `text`, `number`, `date`, `select`, `multiselect`, `checkbox`,
    /// `url`, `relation`.
    pub attr_type: String,
    /// JSON array of options for enumerated types.
    pub options: String,
    pub created_at: String,
}

impl From<Attribute> for AttributeDto {
    fn from(attribute: Attribute) -> Self {
        Self {
            id: attribute.id as i32,
            uid: attribute.uid,
            name: attribute.name,
            attr_type: attribute.attr_type,
            options: attribute.options,
            created_at: attribute.created_at,
        }
    }
}

/// A node as exposed through a view query.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
pub struct NodeDto {
    pub id: i32,
    pub uid: String,
    pub parent_id: Option<i32>,
    pub node_type: String,
    pub title: String,
    pub icon: Option<String>,
    pub sort: i32,
    pub created_at: String,
    pub updated_at: String,
    pub deleted: bool,
}

impl From<Node> for NodeDto {
    fn from(node: Node) -> Self {
        Self {
            id: node.id as i32,
            uid: node.uid,
            parent_id: node.parent_id.map(|parent| parent as i32),
            node_type: node.node_type,
            title: node.title,
            icon: node.icon,
            sort: node.sort as i32,
            created_at: node.created_at,
            updated_at: node.updated_at,
            deleted: node.deleted,
        }
    }
}

/// One attribute value within a query row.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
pub struct ViewAttrValueDto {
    pub attribute_id: i32,
    pub value: Option<String>,
}

impl From<ViewAttrValue> for ViewAttrValueDto {
    fn from(value: ViewAttrValue) -> Self {
        Self {
            attribute_id: value.attribute_id as i32,
            value: value.value,
        }
    }
}

/// One row of a view query: the node, its attribute values, and its group key.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
pub struct ViewRowDto {
    pub node: NodeDto,
    pub values: Vec<ViewAttrValueDto>,
    pub group: Option<String>,
}

impl From<ViewRow> for ViewRowDto {
    fn from(row: ViewRow) -> Self {
        Self {
            node: NodeDto::from(row.node),
            values: row.values.into_iter().map(ViewAttrValueDto::from).collect(),
            group: row.group,
        }
    }
}

/// The result of executing a saved view.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
pub struct ViewQueryDto {
    pub view: ViewDto,
    pub columns: Vec<AttributeDto>,
    pub rows: Vec<ViewRowDto>,
}

impl From<ViewQueryResult> for ViewQueryDto {
    fn from(result: ViewQueryResult) -> Self {
        Self {
            view: ViewDto::from(result.view),
            columns: result.columns.into_iter().map(AttributeDto::from).collect(),
            rows: result.rows.into_iter().map(ViewRowDto::from).collect(),
        }
    }
}

/* -------------------------------------------------------------------------- */
/* Error mapping                                                               */
/* -------------------------------------------------------------------------- */

fn map_view_error(error: ViewError) -> AppError {
    match error {
        ViewError::Invalid(message) => AppError::new(ErrorCode::InvalidQuery, message),
        ViewError::NotFound(what) => AppError::new(ErrorCode::NotFound, format!("{what} not found")),
        ViewError::Sqlite(error) => {
            AppError::with_detail(ErrorCode::Internal, "database error", error.to_string())
        }
        ViewError::Db(error) => match error {
            DbError::Io(io) => {
                AppError::with_detail(ErrorCode::Io, "database I/O error", io.to_string())
            }
            other => AppError::with_detail(ErrorCode::Internal, "database error", other.to_string()),
        },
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

/// List every saved view.
#[tauri::command]
pub fn list_views(db_path: String) -> Result<Vec<ViewDto>, AppError> {
    let conn = open_db(&db_path).map_err(map_open_error)?;
    let views = core_view::list_views(&conn).map_err(map_view_error)?;
    Ok(views.into_iter().map(ViewDto::from).collect())
}

/// Create a saved view and return the stored definition.
#[tauri::command]
pub fn create_view(db_path: String, input: ViewInputDto) -> Result<ViewDto, AppError> {
    let conn = open_db(&db_path).map_err(map_open_error)?;
    let core_input = core_view::ViewInput::from(&input);
    core_view::create_view(&conn, &core_input)
        .map(ViewDto::from)
        .map_err(map_view_error)
}

/// Replace a saved view's definition.
#[tauri::command]
pub fn update_view(db_path: String, id: i32, input: ViewInputDto) -> Result<ViewDto, AppError> {
    let conn = open_db(&db_path).map_err(map_open_error)?;
    let core_input = core_view::ViewInput::from(&input);
    core_view::update_view(&conn, id as i64, &core_input)
        .map(ViewDto::from)
        .map_err(map_view_error)
}

/// Delete a saved view. Returns whether a row was removed.
#[tauri::command]
pub fn delete_view(db_path: String, id: i32) -> Result<bool, AppError> {
    let conn = open_db(&db_path).map_err(map_open_error)?;
    core_view::delete_view(&conn, id as i64).map_err(map_view_error)
}

/// Execute a saved view: apply its filter/sort/group and return the rows.
#[tauri::command]
pub fn query_view(db_path: String, view_id: i32) -> Result<ViewQueryDto, AppError> {
    let conn = open_db(&db_path).map_err(map_open_error)?;
    core_view::query_view(&conn, view_id as i64)
        .map(ViewQueryDto::from)
        .map_err(map_view_error)
}

/// Collects the views commands for the shared tauri-specta builder.
pub fn collect() -> tauri_specta::Commands<tauri::Wry> {
    tauri_specta::collect_commands![
        list_views,
        create_view,
        update_view,
        delete_view,
        query_view
    ]
}
