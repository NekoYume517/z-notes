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

use std::collections::HashMap;

use serde::{Deserialize, Serialize};
use specta::Type;

use znotes_core::db::attr;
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

/// One attribute definition together with its value on a node.
///
/// `note_attributes` returns every global definition (ordered by name) so the
/// metadata panel can offer unassigned definitions as "add property" choices;
/// `value` is `None` when the definition is not set on the node.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
pub struct NoteAttributeValueDto {
    pub attribute: AttributeDto,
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

fn map_db_error(error: DbError) -> AppError {
    match error {
        DbError::Io(io) => {
            AppError::with_detail(ErrorCode::Io, "database I/O error", io.to_string())
        }
        other => AppError::with_detail(ErrorCode::Internal, "database error", other.to_string()),
    }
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

/// List every attribute (property) definition, ordered by name.
#[tauri::command]
pub fn list_attributes(db_path: String) -> Result<Vec<AttributeDto>, AppError> {
    let conn = open_db(&db_path).map_err(map_open_error)?;
    let attributes = attr::list_attributes(&conn).map_err(map_db_error)?;
    Ok(attributes.into_iter().map(AttributeDto::from).collect())
}

/// Create an attribute definition. `options` feeds enumerated types
/// (`select` / `multiselect`) and is ignored for the others.
#[tauri::command]
pub fn create_attribute(
    db_path: String,
    name: String,
    attr_type: String,
    options: Vec<String>,
) -> Result<AttributeDto, AppError> {
    let conn = open_db(&db_path).map_err(map_open_error)?;
    core_view::create_attribute(&conn, &name, &attr_type, &options)
        .map(AttributeDto::from)
        .map_err(map_view_error)
}

/// Assign (or clear) a value on a note's node.
///
/// `None` or a blank string clears the value; the core validates the value
/// against the definition's type and options and returns `INVALID_QUERY` with
/// the reason when it does not fit.
#[tauri::command]
pub fn set_attribute_value(
    db_path: String,
    node_id: i32,
    attribute_id: i32,
    value: Option<String>,
) -> Result<(), AppError> {
    let conn = open_db(&db_path).map_err(map_open_error)?;
    let normalized = value.filter(|raw| !raw.trim().is_empty());
    core_view::set_attribute_value(
        &conn,
        i64::from(node_id),
        i64::from(attribute_id),
        normalized.as_deref(),
    )
    .map_err(map_view_error)
}

/// Every attribute definition with the value it holds on `note_id`.
///
/// Definitions not set on the note come back with `value: None`, so the
/// metadata panel can list them as "add property" candidates and show the
/// assigned ones in one call.
#[tauri::command]
pub fn note_attributes(
    db_path: String,
    note_id: i32,
) -> Result<Vec<NoteAttributeValueDto>, AppError> {
    let conn = open_db(&db_path).map_err(map_open_error)?;
    let definitions = attr::list_attributes(&conn).map_err(map_db_error)?;
    let values = attr::attribute_values(&conn, i64::from(note_id)).map_err(map_db_error)?;
    let mut by_id: HashMap<i64, Option<String>> = values
        .into_iter()
        .map(|row| (row.attribute_id, row.value))
        .collect();
    Ok(definitions
        .into_iter()
        .map(|definition| {
            let value = by_id.remove(&definition.id).flatten();
            NoteAttributeValueDto {
                attribute: AttributeDto::from(definition),
                value,
            }
        })
        .collect())
}

/// Collects the views commands for the shared tauri-specta builder.
pub fn collect() -> tauri_specta::Commands<tauri::Wry> {
    tauri_specta::collect_commands![
        list_views,
        create_view,
        update_view,
        delete_view,
        query_view,
        list_attributes,
        create_attribute,
        set_attribute_value,
        note_attributes
    ]
}

#[cfg(test)]
mod tests {
    use std::time::{SystemTime, UNIX_EPOCH};

    use super::*;
    use znotes_core::note::create_note;

    /// A throwaway database directory with a file-backed index inside it.
    fn temp_db_path() -> std::path::PathBuf {
        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        std::env::temp_dir()
            .join(format!("znotes-metadata-{}-{stamp}", std::process::id()))
            .join(".znotes")
            .join("index.db")
    }

    fn cleanup(db_path: &std::path::Path) {
        if let Some(dir) = db_path.parent().and_then(|p| p.parent()) {
            let _ = std::fs::remove_dir_all(dir);
        }
    }

    fn temp_note(db_path: &std::path::Path) -> i32 {
        let conn = open_db(db_path).unwrap();
        let note = create_note(&conn, None, "元数据测试", Some("正文")).unwrap();
        note.node.id as i32
    }

    #[test]
    fn create_list_set_clear_and_note_attributes_round_trip() {
        let db_path = temp_db_path();
        let db = db_path.to_string_lossy().to_string();
        let note_id = temp_note(&db_path);

        assert!(list_attributes(db.clone()).unwrap().is_empty());
        assert!(note_attributes(db.clone(), note_id).unwrap().is_empty());

        let status = create_attribute(
            db.clone(),
            "状态".into(),
            "select".into(),
            vec!["todo".into(), "done".into()],
        )
        .unwrap();
        assert_eq!(status.name, "状态");
        assert_eq!(status.attr_type, "select");
        assert!(status.options.contains("todo"));

        let score = create_attribute(db.clone(), "评分".into(), "number".into(), vec![]).unwrap();
        let listed = list_attributes(db.clone()).unwrap();
        assert_eq!(listed.len(), 2);

        // Every definition is returned for a note, unset ones with value None.
        let all = note_attributes(db.clone(), note_id).unwrap();
        assert_eq!(all.len(), 2);
        assert!(all.iter().all(|entry| entry.value.is_none()));

        set_attribute_value(db.clone(), note_id, status.id, Some("done".into())).unwrap();
        set_attribute_value(db.clone(), note_id, score.id, Some("8".into())).unwrap();
        let filled = note_attributes(db.clone(), note_id).unwrap();
        let status_entry = filled
            .iter()
            .find(|entry| entry.attribute.id == status.id)
            .unwrap();
        assert_eq!(status_entry.value.as_deref(), Some("done"));
        let score_entry = filled
            .iter()
            .find(|entry| entry.attribute.id == score.id)
            .unwrap();
        assert_eq!(score_entry.value.as_deref(), Some("8"));

        // Invalid values are rejected with INVALID_QUERY and leave the old value.
        let error =
            set_attribute_value(db.clone(), note_id, status.id, Some("nope".into())).unwrap_err();
        assert_eq!(error.code, ErrorCode::InvalidQuery);
        let after_bad = note_attributes(db.clone(), note_id).unwrap();
        assert_eq!(
            after_bad
                .iter()
                .find(|entry| entry.attribute.id == status.id)
                .unwrap()
                .value
                .as_deref(),
            Some("done")
        );

        // None and blank strings clear the value.
        set_attribute_value(db.clone(), note_id, status.id, None).unwrap();
        set_attribute_value(db.clone(), note_id, score.id, Some("   ".into())).unwrap();
        let cleared = note_attributes(db.clone(), note_id).unwrap();
        assert!(cleared.iter().all(|entry| entry.value.is_none()));

        cleanup(&db_path);
    }

    #[test]
    fn create_attribute_rejects_invalid_type_and_duplicate_name() {
        let db_path = temp_db_path();
        let db = db_path.to_string_lossy().to_string();

        let invalid = create_attribute(db.clone(), "坏类型".into(), "blob".into(), vec![]).unwrap_err();
        assert_eq!(invalid.code, ErrorCode::InvalidQuery);

        let empty = create_attribute(db.clone(), "  ".into(), "text".into(), vec![]).unwrap_err();
        assert_eq!(empty.code, ErrorCode::InvalidQuery);

        create_attribute(db.clone(), "标签2".into(), "text".into(), vec![]).unwrap();
        let duplicate = create_attribute(db.clone(), "标签2".into(), "text".into(), vec![]).unwrap_err();
        assert_eq!(duplicate.code, ErrorCode::InvalidQuery);

        cleanup(&db_path);
    }

    #[test]
    fn note_attribute_value_dto_maps_definition_and_value() {
        let dto = NoteAttributeValueDto {
            attribute: AttributeDto {
                id: 3,
                uid: "a-uid".into(),
                name: "日期".into(),
                attr_type: "date".into(),
                options: "[]".into(),
                created_at: "2026-12-18T00:00:00.000Z".into(),
            },
            value: Some("2026-12-18".into()),
        };
        assert_eq!(dto.attribute.name, "日期");
        assert_eq!(dto.value.as_deref(), Some("2026-12-18"));
    }
}
