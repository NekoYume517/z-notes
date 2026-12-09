//! Property (attribute) definitions and saved-view queries — the "Bases" layer.
//!
//! N10 already created the tables (`attributes`, `node_attr_values`, `views`);
//! this module adds the behaviour on top of them:
//!
//! * The eight contract attribute types (`text`, `number`, `date`, `select`,
//!   `multiselect`, `checkbox`, `url`, `relation`) with storage + validation.
//! * CRUD for saved view definitions (`table` / `board` / `calendar` / `list`).
//! * [`query_view`], which reads a saved view and returns its nodes together
//!   with their attribute values, applying the stored `filter`, `sort` and
//!   `group_by` documents.
//!
//! The crate deliberately has no `serde_json` dependency (it only carries a
//! handful of small, general-purpose crates), so view definitions — whose
//! `filter`/`sort`/`group_by` columns are JSON text — are decoded by a compact,
//! self-contained JSON reader defined at the bottom of this file. The subset is
//! exactly what the view contract uses: objects, arrays, strings, numbers,
//! booleans and `null`.
//!
//! Errors carry a distinction the command layer needs: invalid input vs. a
//! missing row vs. an underlying database failure.

use std::cmp::Ordering;
use std::collections::HashMap;

use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};
use thiserror::Error;

use super::attr;
use super::schema::{Attribute, Node, View};
use super::DbError;

/// Errors produced by view/property operations.
///
/// [`ViewError::Invalid`] means the caller supplied something the contract does
/// not allow (an unknown attribute type, an out-of-range option, a malformed
/// view document); the command layer maps it to `INVALID_QUERY`. [`ViewError::
/// NotFound`] maps to `NOT_FOUND`. Everything else wraps [`DbError`].
#[derive(Debug, Error)]
pub enum ViewError {
    /// Invalid user input.
    #[error("invalid input: {0}")]
    Invalid(String),
    /// A requested row does not exist.
    #[error("{0} not found")]
    NotFound(String),
    /// Underlying SQLite failure (from a raw `rusqlite` call).
    #[error("sqlite error: {0}")]
    Sqlite(#[from] rusqlite::Error),
    /// Underlying database failure.
    #[error(transparent)]
    Db(#[from] DbError),
}

/// Convenience alias for results produced by this module.
pub type ViewResult<T> = Result<T, ViewError>;

/* -------------------------------------------------------------------------- */
/* Attribute (property) types                                                  */
/* -------------------------------------------------------------------------- */

/// The eight attribute types the contract recognises, in canonical order.
pub const ATTRIBUTE_TYPES: [&str; 8] = [
    "text",
    "number",
    "date",
    "select",
    "multiselect",
    "checkbox",
    "url",
    "relation",
];

/// Whether `attr_type` is one of [`ATTRIBUTE_TYPES`].
pub fn is_valid_attribute_type(attr_type: &str) -> bool {
    ATTRIBUTE_TYPES.contains(&attr_type)
}

/// Validate an attribute type, yielding [`ViewError::Invalid`] otherwise.
pub fn validate_attribute_type(attr_type: &str) -> ViewResult<()> {
    if is_valid_attribute_type(attr_type) {
        Ok(())
    } else {
        Err(ViewError::Invalid(format!(
            "unsupported attribute type `{attr_type}` (expected one of {})",
            ATTRIBUTE_TYPES.join(", ")
        )))
    }
}

/// Create a global attribute definition.
///
/// `options` supplies the allowed values for `select`/`multiselect` (ignored by
/// the other types); they are stored as a JSON string array. A duplicate `name`
/// is rejected as [`ViewError::Invalid`].
pub fn create_attribute(
    conn: &Connection,
    name: &str,
    attr_type: &str,
    options: &[String],
) -> ViewResult<Attribute> {
    validate_attribute_type(attr_type)?;
    let name = name.trim();
    if name.is_empty() {
        return Err(ViewError::Invalid("attribute name must not be empty".into()));
    }
    let options_json = encode_string_array(options);
    let uid = super::new_uid();
    let result = conn.execute(
        "INSERT INTO attributes (uid, name, type, options) VALUES (?1, ?2, ?3, ?4)",
        params![uid, name, attr_type, options_json],
    );
    match result {
        Ok(_) => {}
        Err(rusqlite::Error::SqliteFailure(err, _))
            if err.code == rusqlite::ErrorCode::ConstraintViolation =>
        {
            return Err(ViewError::Invalid(format!(
                "an attribute named `{name}` already exists"
            )));
        }
        Err(other) => return Err(ViewError::Db(DbError::Sqlite(other))),
    }
    let id = conn.last_insert_rowid();
    attr::get_attribute(conn, id)?.ok_or_else(|| ViewError::NotFound(format!("attribute {id}")))
}

/// Validate a raw attribute value against its definition's type (and, for
/// enumerated types, its `options`). `None` (a cleared value) is always valid.
///
/// * `number` — must parse as an `f64`.
/// * `date` — `YYYY-MM-DD`, optionally followed by an ISO time.
/// * `checkbox` — `true` / `false` / `1` / `0`.
/// * `url` — must contain a scheme (`scheme://…`).
/// * `relation` — a node id (integer).
/// * `select` — must be one of `options`.
/// * `multiselect` — a JSON array whose every element is one of `options`.
/// * `text` — anything.
pub fn validate_attribute_value(
    attr_type: &str,
    options_json: &str,
    value: Option<&str>,
) -> ViewResult<()> {
    let Some(raw) = value else {
        return Ok(());
    };
    match attr_type {
        "text" => Ok(()),
        "number" => {
            raw.trim()
                .parse::<f64>()
                .map(|_| ())
                .map_err(|_| ViewError::Invalid(format!("`{raw}` is not a valid number")))
        }
        "date" => validate_date(raw),
        "checkbox" => match raw.trim() {
            "true" | "false" | "1" | "0" => Ok(()),
            _ => Err(ViewError::Invalid(format!(
                "`{raw}` is not a valid checkbox value (expected true/false)"
            ))),
        },
        "url" => {
            if raw.contains("://") {
                Ok(())
            } else {
                Err(ViewError::Invalid(format!(
                    "`{raw}` is not a valid url (expected scheme://…)"
                )))
            }
        }
        "relation" => raw
            .trim()
            .parse::<i64>()
            .map(|_| ())
            .map_err(|_| ViewError::Invalid(format!("`{raw}` is not a valid relation (node id)"))),
        "select" => {
            let options = parse_options(options_json)?;
            if options.iter().any(|o| o == raw) {
                Ok(())
            } else {
                Err(ViewError::Invalid(format!(
                    "`{raw}` is not one of the allowed options for this select attribute"
                )))
            }
        }
        "multiselect" => {
            let parsed = parse_json(raw)?;
            let items = parsed.as_array().ok_or_else(|| {
                ViewError::Invalid("a multiselect value must be a JSON array".into())
            })?;
            let options = parse_options(options_json)?;
            for item in items {
                let s = item.as_str().ok_or_else(|| {
                    ViewError::Invalid("multiselect entries must be strings".into())
                })?;
                if !options.iter().any(|o| o == s) {
                    return Err(ViewError::Invalid(format!(
                        "`{s}` is not one of the allowed options for this multiselect attribute"
                    )));
                }
            }
            Ok(())
        }
        other => Err(ViewError::Invalid(format!(
            "unsupported attribute type `{other}`"
        ))),
    }
}

/// Assign (or clear) an attribute value on a node, validating it first.
///
/// Values are upserted so a node holds at most one value per attribute.
pub fn set_attribute_value(
    conn: &Connection,
    node_id: i64,
    attribute_id: i64,
    value: Option<&str>,
) -> ViewResult<()> {
    let attribute = attr::get_attribute(conn, attribute_id)?
        .ok_or_else(|| ViewError::NotFound(format!("attribute {attribute_id}")))?;
    validate_attribute_value(&attribute.attr_type, &attribute.options, value)?;
    conn.execute(
        "INSERT INTO node_attr_values (node_id, attribute_id, value) VALUES (?1, ?2, ?3) \
         ON CONFLICT(node_id, attribute_id) DO UPDATE SET value = excluded.value",
        params![node_id, attribute_id, value],
    )?;
    Ok(())
}

/// All of a node's attribute values as `(attribute_id, value)` pairs.
pub fn node_values(conn: &Connection, node_id: i64) -> ViewResult<Vec<(i64, Option<String>)>> {
    let values = attr::attribute_values(conn, node_id)?;
    Ok(values
        .into_iter()
        .map(|v| (v.attribute_id, v.value))
        .collect())
}

/* -------------------------------------------------------------------------- */
/* View definitions                                                            */
/* -------------------------------------------------------------------------- */

/// The four view types the contract recognises.
pub const VIEW_TYPES: [&str; 4] = ["table", "board", "calendar", "list"];

/// Whether `view_type` is one of [`VIEW_TYPES`].
pub fn is_valid_view_type(view_type: &str) -> bool {
    VIEW_TYPES.contains(&view_type)
}

/// Validate a view type, yielding [`ViewError::Invalid`] otherwise.
pub fn validate_view_type(view_type: &str) -> ViewResult<()> {
    if is_valid_view_type(view_type) {
        Ok(())
    } else {
        Err(ViewError::Invalid(format!(
            "unsupported view type `{view_type}` (expected one of {})",
            VIEW_TYPES.join(", ")
        )))
    }
}

/// Input for creating or updating a view. `filter`, `sort` and `group_by` are
/// JSON documents (as text); `None` selects the empty default (`{}`, `[]`,
/// `{}`). Supplied documents are parsed so a malformed one is rejected up front.
#[derive(Debug, Clone)]
pub struct ViewInput {
    pub name: String,
    pub view_type: String,
    pub filter: Option<String>,
    pub sort: Option<String>,
    pub group_by: Option<String>,
}

impl ViewInput {
    /// Build input with only the required fields; the JSON documents default.
    pub fn new(name: impl Into<String>, view_type: impl Into<String>) -> Self {
        Self {
            name: name.into(),
            view_type: view_type.into(),
            filter: None,
            sort: None,
            group_by: None,
        }
    }

    fn resolved_documents(&self) -> ViewResult<(String, String, String)> {
        Ok((
            resolve_json(self.filter.as_deref(), "{}", "filter")?,
            resolve_json(self.sort.as_deref(), "[]", "sort")?,
            resolve_json(self.group_by.as_deref(), "{}", "group_by")?,
        ))
    }
}

fn resolve_json(input: Option<&str>, default: &str, label: &str) -> ViewResult<String> {
    let text = input
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(default);
    parse_json(text).map_err(|e| ViewError::Invalid(format!("invalid {label} JSON: {e}")))?;
    Ok(text.to_string())
}

/// Create a saved view and return the stored row.
pub fn create_view(conn: &Connection, input: &ViewInput) -> ViewResult<View> {
    validate_view_type(&input.view_type)?;
    let name = input.name.trim();
    if name.is_empty() {
        return Err(ViewError::Invalid("view name must not be empty".into()));
    }
    let (filter, sort, group_by) = input.resolved_documents()?;
    let uid = super::new_uid();
    conn.execute(
        "INSERT INTO views (uid, name, type, \"filter\", \"sort\", group_by) \
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        params![uid, name, input.view_type, filter, sort, group_by],
    )?;
    let id = conn.last_insert_rowid();
    get_view(conn, id)?.ok_or_else(|| ViewError::NotFound(format!("view {id}")))
}

/// List every saved view in creation order.
pub fn list_views(conn: &Connection) -> ViewResult<Vec<View>> {
    Ok(attr::list_views(conn)?)
}

/// Fetch a saved view by id.
pub fn get_view(conn: &Connection, id: i64) -> ViewResult<Option<View>> {
    Ok(attr::get_view(conn, id)?)
}

/// Replace a saved view's definition. Returns the updated row, or
/// [`ViewError::NotFound`] if `id` does not exist.
pub fn update_view(conn: &Connection, id: i64, input: &ViewInput) -> ViewResult<View> {
    validate_view_type(&input.view_type)?;
    let name = input.name.trim();
    if name.is_empty() {
        return Err(ViewError::Invalid("view name must not be empty".into()));
    }
    let (filter, sort, group_by) = input.resolved_documents()?;
    let changed = conn.execute(
        "UPDATE views SET name = ?1, type = ?2, \"filter\" = ?3, \"sort\" = ?4, \
         group_by = ?5, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?6",
        params![name, input.view_type, filter, sort, group_by, id],
    )?;
    if changed == 0 {
        return Err(ViewError::NotFound(format!("view {id}")));
    }
    get_view(conn, id)?.ok_or_else(|| ViewError::NotFound(format!("view {id}")))
}

/// Delete a saved view. Returns `true` if a row was removed.
pub fn delete_view(conn: &Connection, id: i64) -> ViewResult<bool> {
    let changed = conn.execute("DELETE FROM views WHERE id = ?1", [id])?;
    Ok(changed > 0)
}

/* -------------------------------------------------------------------------- */
/* View queries                                                                */
/* -------------------------------------------------------------------------- */

/// One attribute value attached to a query row.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ViewAttrValue {
    pub attribute_id: i64,
    pub value: Option<String>,
}

/// One node produced by [`query_view`], with its attribute values and the
/// computed group key (when the view defines `group_by`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ViewRow {
    pub node: Node,
    pub values: Vec<ViewAttrValue>,
    /// The `group_by` key for this row, if the view groups.
    pub group: Option<String>,
}

/// The full result of [`query_view`]: the view itself, the attribute columns
/// (definitions), and the filtered/sorted/grouped rows.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ViewQueryResult {
    pub view: View,
    pub columns: Vec<Attribute>,
    pub rows: Vec<ViewRow>,
}

/// Execute a saved view.
///
/// Loads every non-deleted node, applies the view's `filter` document, orders
/// the survivors by its `sort` document, and annotates each row with the
/// `group_by` key before (stably) ordering rows by group.
pub fn query_view(conn: &Connection, view_id: i64) -> ViewResult<ViewQueryResult> {
    let view =
        get_view(conn, view_id)?.ok_or_else(|| ViewError::NotFound(format!("view {view_id}")))?;

    // Column definitions, plus name -> id and id lookups for field resolution.
    let columns = attr::list_attributes(conn)?;
    let mut name_to_id: HashMap<String, i64> = HashMap::new();
    for attribute in &columns {
        name_to_id.insert(attribute.name.clone(), attribute.id);
    }

    // All attribute values, grouped by node.
    let mut values_map: HashMap<i64, HashMap<i64, Option<String>>> = HashMap::new();
    {
        let mut stmt = conn.prepare("SELECT node_id, attribute_id, value FROM node_attr_values")?;
        let rows = stmt.query_map([], |row| {
            Ok((
                row.get::<_, i64>(0)?,
                row.get::<_, i64>(1)?,
                row.get::<_, Option<String>>(2)?,
            ))
        })?;
        for row in rows {
            let (node_id, attribute_id, value) = row?;
            values_map.entry(node_id).or_default().insert(attribute_id, value);
        }
    }

    // Candidate nodes: everything not soft-deleted, in tree order.
    let mut nodes: Vec<Node> = {
        let mut stmt = conn.prepare(
            "SELECT id, uid, parent_id, type, title, icon, sort, created_at, updated_at, deleted \
             FROM nodes WHERE deleted = 0 ORDER BY sort, id",
        )?;
        let collected = stmt
            .query_map([], Node::from_row)?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        collected
    };

    // Filter.
    let filter = parse_json(view.filter.trim())?;
    nodes.retain(|node| {
        let values = values_map.get(&node.id);
        matches_filter(&filter, node, values, &name_to_id).unwrap_or(false)
    });

    // Sort.
    let sort_spec = parse_json(view.sort.trim())?;
    let sorts = parse_sort_specs(&sort_spec)?;
    sort_nodes(&mut nodes, &sorts, &values_map, &name_to_id);

    // Group key (optional).
    let group_by = parse_json(view.group_by.trim())?;
    let group_field = group_by
        .get("field")
        .and_then(|value| value.as_str())
        .map(str::to_string);

    // Materialise rows.
    let mut rows: Vec<ViewRow> = Vec::with_capacity(nodes.len());
    for node in nodes {
        let values = values_map.get(&node.id);
        let cells = columns
            .iter()
            .map(|attribute| ViewAttrValue {
                attribute_id: attribute.id,
                value: values
                    .and_then(|map| map.get(&attribute.id))
                    .cloned()
                    .flatten(),
            })
            .collect();
        let group = group_field
            .as_deref()
            .map(|field| field_value(field, &node, values, &name_to_id).unwrap_or_default());
        rows.push(ViewRow {
            node,
            values: cells,
            group,
        });
    }

    if group_field.is_some() {
        rows.sort_by(|a, b| {
            a.group
                .as_deref()
                .unwrap_or("")
                .cmp(b.group.as_deref().unwrap_or(""))
        });
    }

    Ok(ViewQueryResult {
        view,
        columns,
        rows,
    })
}

/* -------------------------------------------------------------------------- */
/* Query helpers                                                               */
/* -------------------------------------------------------------------------- */

/// A parsed sort key.
struct SortSpec {
    field: String,
    desc: bool,
}

fn parse_sort_specs(sort: &Json) -> ViewResult<Vec<SortSpec>> {
    match sort {
        Json::Array(items) => items
            .iter()
            .map(|item| {
                let field = item
                    .get("field")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| ViewError::Invalid("sort item is missing `field`".into()))?
                    .to_string();
                let desc = item
                    .get("dir")
                    .and_then(|v| v.as_str())
                    .map(|dir| dir.eq_ignore_ascii_case("desc"))
                    .unwrap_or(false);
                Ok(SortSpec { field, desc })
            })
            .collect(),
        Json::Null => Ok(Vec::new()),
        Json::Object(entries) if entries.is_empty() => Ok(Vec::new()),
        _ => Err(ViewError::Invalid("sort must be a JSON array".into())),
    }
}

fn sort_nodes(
    nodes: &mut [Node],
    sorts: &[SortSpec],
    values: &HashMap<i64, HashMap<i64, Option<String>>>,
    name_to_id: &HashMap<String, i64>,
) {
    if sorts.is_empty() {
        // Preserve the SQL ordering (sort, id).
        return;
    }
    nodes.sort_by(|a, b| {
        for spec in sorts {
            let left = field_value(&spec.field, a, values.get(&a.id), name_to_id);
            let right = field_value(&spec.field, b, values.get(&b.id), name_to_id);
            let ordering = compare_options(left.as_deref(), right.as_deref());
            let ordering = if spec.desc {
                ordering.reverse()
            } else {
                ordering
            };
            if ordering != Ordering::Equal {
                return ordering;
            }
        }
        Ordering::Equal
    });
}

/// Order two option strings, numerically when both parse as numbers, otherwise
/// lexically. Missing values sort first in ascending order.
fn compare_options(left: Option<&str>, right: Option<&str>) -> Ordering {
    match (left, right) {
        (Some(a), Some(b)) => match (a.parse::<f64>(), b.parse::<f64>()) {
            (Ok(x), Ok(y)) => x.partial_cmp(&y).unwrap_or(Ordering::Equal),
            _ => a.cmp(b),
        },
        (None, Some(_)) => Ordering::Less,
        (Some(_), None) => Ordering::Greater,
        (None, None) => Ordering::Equal,
    }
}

/// Resolve a filter/sort/group field to its textual value for a node.
///
/// Built-in node fields (`id`, `uid`, `type`, `title`, `icon`, `sort`,
/// `parent_id`, `created_at`, `updated_at`, `deleted`) resolve directly; any
/// other name resolves through the attribute definitions.
fn field_value(
    field: &str,
    node: &Node,
    values: Option<&HashMap<i64, Option<String>>>,
    name_to_id: &HashMap<String, i64>,
) -> Option<String> {
    match field {
        "id" => Some(node.id.to_string()),
        "uid" => Some(node.uid.clone()),
        "type" | "node_type" => Some(node.node_type.clone()),
        "title" => Some(node.title.clone()),
        "icon" => node.icon.clone(),
        "sort" => Some(node.sort.to_string()),
        "created_at" => Some(node.created_at.clone()),
        "updated_at" => Some(node.updated_at.clone()),
        "parent_id" => node.parent_id.map(|p| p.to_string()),
        "deleted" => Some(if node.deleted { "1" } else { "0" }.to_string()),
        _ => name_to_id
            .get(field)
            .and_then(|attribute_id| values.and_then(|map| map.get(attribute_id)))
            .cloned()
            .flatten(),
    }
}

fn matches_filter(
    filter: &Json,
    node: &Node,
    values: Option<&HashMap<i64, Option<String>>>,
    name_to_id: &HashMap<String, i64>,
) -> ViewResult<bool> {
    if let Json::Object(entries) = filter {
        if entries.is_empty() {
            return Ok(true);
        }
    }

    if let Some(all) = filter.get("all") {
        let conditions = all
            .as_array()
            .ok_or_else(|| ViewError::Invalid("`all` must be an array".into()))?;
        for condition in conditions {
            if !matches_filter(condition, node, values, name_to_id)? {
                return Ok(false);
            }
        }
        return Ok(true);
    }

    if let Some(any) = filter.get("any") {
        let conditions = any
            .as_array()
            .ok_or_else(|| ViewError::Invalid("`any` must be an array".into()))?;
        for condition in conditions {
            if matches_filter(condition, node, values, name_to_id)? {
                return Ok(true);
            }
        }
        return Ok(conditions.is_empty());
    }

    if filter.get("field").is_some() {
        return eval_condition(filter, node, values, name_to_id);
    }

    // An object with no recognised keys imposes no constraint.
    Ok(true)
}

fn eval_condition(
    condition: &Json,
    node: &Node,
    values: Option<&HashMap<i64, Option<String>>>,
    name_to_id: &HashMap<String, i64>,
) -> ViewResult<bool> {
    let field = condition
        .get("field")
        .and_then(|v| v.as_str())
        .ok_or_else(|| ViewError::Invalid("filter condition is missing `field`".into()))?;
    let left = field_value(field, node, values, name_to_id);

    if let Some(rhs) = condition.get("eq") {
        return Ok(value_equals(left.as_deref(), rhs));
    }
    if let Some(rhs) = condition.get("ne") {
        return Ok(!value_equals(left.as_deref(), rhs));
    }
    if let Some(rhs) = condition.get("contains") {
        let needle = rhs.scalar_text().unwrap_or_default();
        return Ok(left.map(|l| l.contains(&needle)).unwrap_or(false));
    }
    if let Some(rhs) = condition.get("starts_with") {
        let needle = rhs.scalar_text().unwrap_or_default();
        return Ok(left.map(|l| l.starts_with(&needle)).unwrap_or(false));
    }
    if let Some(rhs) = condition.get("in") {
        let options = rhs
            .as_array()
            .ok_or_else(|| ViewError::Invalid("`in` must be an array".into()))?;
        return Ok(left
            .map(|l| {
                options
                    .iter()
                    .any(|opt| opt.scalar_text().as_deref() == Some(l.as_str()))
            })
            .unwrap_or(false));
    }
    if let Some(rhs) = condition.get("gt") {
        return Ok(order_against(left.as_deref(), rhs).map(|o| o == Ordering::Greater).unwrap_or(false));
    }
    if let Some(rhs) = condition.get("gte") {
        return Ok(order_against(left.as_deref(), rhs)
            .map(|o| o != Ordering::Less)
            .unwrap_or(false));
    }
    if let Some(rhs) = condition.get("lt") {
        return Ok(order_against(left.as_deref(), rhs).map(|o| o == Ordering::Less).unwrap_or(false));
    }
    if let Some(rhs) = condition.get("lte") {
        return Ok(order_against(left.as_deref(), rhs)
            .map(|o| o != Ordering::Greater)
            .unwrap_or(false));
    }
    if condition.get("is_empty").is_some() {
        return Ok(left.map(|l| is_blank(&l)).unwrap_or(true));
    }
    if condition.get("not_empty").is_some() {
        return Ok(left.map(|l| !is_blank(&l)).unwrap_or(false));
    }

    Err(ViewError::Invalid(format!(
        "unsupported filter condition on `{field}`"
    )))
}

fn is_blank(value: &str) -> bool {
    let trimmed = value.trim();
    trimmed.is_empty() || trimmed == "[]" || trimmed == "null"
}

fn value_equals(left: Option<&str>, rhs: &Json) -> bool {
    let Some(left) = left else {
        return matches!(rhs, Json::Null);
    };
    match rhs {
        Json::Null => false,
        Json::String(s) => left == s,
        Json::Number(n) => left.parse::<f64>().map(|v| v == *n).unwrap_or(false) || left == n.to_string(),
        Json::Bool(b) => left == b.to_string(),
        _ => false,
    }
}

fn order_against(left: Option<&str>, rhs: &Json) -> Option<Ordering> {
    let left = left?;
    let right = rhs.scalar_text()?;
    match (left.parse::<f64>(), right.parse::<f64>()) {
        (Ok(a), Ok(b)) => a.partial_cmp(&b),
        _ => Some(left.cmp(&right)),
    }
}

/* -------------------------------------------------------------------------- */
/* Attribute option helpers                                                    */
/* -------------------------------------------------------------------------- */

fn parse_options(options_json: &str) -> ViewResult<Vec<String>> {
    if options_json.trim().is_empty() {
        return Ok(Vec::new());
    }
    let parsed = parse_json(options_json)?;
    match parsed {
        Json::Array(items) => items
            .iter()
            .map(|item| {
                item.as_str()
                    .map(str::to_string)
                    .ok_or_else(|| ViewError::Invalid("attribute option must be a string".into()))
            })
            .collect(),
        _ => Err(ViewError::Invalid(
            "attribute `options` must be a JSON array".into(),
        )),
    }
}

fn encode_string_array(items: &[String]) -> String {
    let mut out = String::from("[");
    for (index, item) in items.iter().enumerate() {
        if index > 0 {
            out.push(',');
        }
        out.push('"');
        for ch in item.chars() {
            match ch {
                '"' => out.push_str("\\\""),
                '\\' => out.push_str("\\\\"),
                '\n' => out.push_str("\\n"),
                '\r' => out.push_str("\\r"),
                '\t' => out.push_str("\\t"),
                other => out.push(other),
            }
        }
        out.push('"');
    }
    out.push(']');
    out
}

fn validate_date(raw: &str) -> ViewResult<()> {
    let value = raw.trim();
    if !value.is_ascii() || value.len() < 10 {
        return Err(ViewError::Invalid(format!(
            "`{raw}` is not a valid ISO date (expected YYYY-MM-DD)"
        )));
    }
    let bytes = value.as_bytes();
    let shaped = bytes[4] == b'-'
        && bytes[7] == b'-'
        && value[..4].bytes().all(|b| b.is_ascii_digit())
        && value[5..7].bytes().all(|b| b.is_ascii_digit())
        && value[8..10].bytes().all(|b| b.is_ascii_digit());
    if !shaped {
        return Err(ViewError::Invalid(format!(
            "`{raw}` is not a valid ISO date (expected YYYY-MM-DD)"
        )));
    }
    let month: u32 = value[5..7].parse().unwrap_or(0);
    let day: u32 = value[8..10].parse().unwrap_or(0);
    if !(1..=12).contains(&month) || !(1..=31).contains(&day) {
        return Err(ViewError::Invalid(format!(
            "`{raw}` is not a valid calendar date"
        )));
    }
    Ok(())
}

/* -------------------------------------------------------------------------- */
/* Minimal JSON reader                                                         */
/* -------------------------------------------------------------------------- */

/// A decoded JSON value. Only the shapes a view document uses are modelled.
#[derive(Debug, Clone, PartialEq)]
pub enum Json {
    Null,
    Bool(bool),
    Number(f64),
    String(String),
    Array(Vec<Json>),
    Object(Vec<(String, Json)>),
}

impl Json {
    /// Object member lookup (`None` for non-objects / missing keys).
    pub fn get(&self, key: &str) -> Option<&Json> {
        match self {
            Json::Object(entries) => entries.iter().find(|(k, _)| k == key).map(|(_, v)| v),
            _ => None,
        }
    }

    /// The string payload, if this is a JSON string.
    pub fn as_str(&self) -> Option<&str> {
        match self {
            Json::String(s) => Some(s),
            _ => None,
        }
    }

    /// The elements, if this is a JSON array.
    pub fn as_array(&self) -> Option<&[Json]> {
        match self {
            Json::Array(items) => Some(items),
            _ => None,
        }
    }

    /// Render a scalar (`null`/bool/number/string) as text; composites yield
    /// `None`.
    pub fn scalar_text(&self) -> Option<String> {
        match self {
            Json::Null => None,
            Json::Bool(b) => Some(b.to_string()),
            Json::Number(n) => Some(n.to_string()),
            Json::String(s) => Some(s.clone()),
            Json::Array(_) | Json::Object(_) => None,
        }
    }
}

/// Parse a JSON document into a [`Json`] value.
pub fn parse_json(input: &str) -> ViewResult<Json> {
    let mut parser = Parser::new(input);
    let value = parser.parse_value()?;
    parser.skip_ws();
    if parser.pos != parser.bytes.len() {
        return Err(ViewError::Invalid(
            "trailing characters after JSON value".into(),
        ));
    }
    Ok(value)
}

struct Parser<'a> {
    bytes: &'a [u8],
    pos: usize,
}

impl<'a> Parser<'a> {
    fn new(input: &'a str) -> Self {
        Self {
            bytes: input.as_bytes(),
            pos: 0,
        }
    }

    fn peek(&self) -> Option<u8> {
        self.bytes.get(self.pos).copied()
    }

    fn skip_ws(&mut self) {
        while let Some(byte) = self.peek() {
            if matches!(byte, b' ' | b'\t' | b'\n' | b'\r') {
                self.pos += 1;
            } else {
                break;
            }
        }
    }

    fn parse_value(&mut self) -> ViewResult<Json> {
        self.skip_ws();
        match self.peek() {
            Some(b'{') => self.parse_object(),
            Some(b'[') => self.parse_array(),
            Some(b'"') => Ok(Json::String(self.parse_string()?)),
            Some(b't') => {
                self.expect_literal("true")?;
                Ok(Json::Bool(true))
            }
            Some(b'f') => {
                self.expect_literal("false")?;
                Ok(Json::Bool(false))
            }
            Some(b'n') => {
                self.expect_literal("null")?;
                Ok(Json::Null)
            }
            Some(byte) if byte == b'-' || byte.is_ascii_digit() => self.parse_number(),
            _ => Err(ViewError::Invalid("unexpected character in JSON".into())),
        }
    }

    fn parse_object(&mut self) -> ViewResult<Json> {
        self.pos += 1; // consume '{'
        let mut entries = Vec::new();
        self.skip_ws();
        if self.peek() == Some(b'}') {
            self.pos += 1;
            return Ok(Json::Object(entries));
        }
        loop {
            self.skip_ws();
            if self.peek() != Some(b'"') {
                return Err(ViewError::Invalid(
                    "JSON object key must be a string".into(),
                ));
            }
            let key = self.parse_string()?;
            self.skip_ws();
            if self.peek() != Some(b':') {
                return Err(ViewError::Invalid(
                    "expected ':' after JSON object key".into(),
                ));
            }
            self.pos += 1;
            let value = self.parse_value()?;
            entries.push((key, value));
            self.skip_ws();
            match self.peek() {
                Some(b',') => self.pos += 1,
                Some(b'}') => {
                    self.pos += 1;
                    break;
                }
                _ => {
                    return Err(ViewError::Invalid(
                        "expected ',' or '}' in JSON object".into(),
                    ))
                }
            }
        }
        Ok(Json::Object(entries))
    }

    fn parse_array(&mut self) -> ViewResult<Json> {
        self.pos += 1; // consume '['
        let mut items = Vec::new();
        self.skip_ws();
        if self.peek() == Some(b']') {
            self.pos += 1;
            return Ok(Json::Array(items));
        }
        loop {
            items.push(self.parse_value()?);
            self.skip_ws();
            match self.peek() {
                Some(b',') => self.pos += 1,
                Some(b']') => {
                    self.pos += 1;
                    break;
                }
                _ => {
                    return Err(ViewError::Invalid(
                        "expected ',' or ']' in JSON array".into(),
                    ))
                }
            }
        }
        Ok(Json::Array(items))
    }

    fn parse_string(&mut self) -> ViewResult<String> {
        self.pos += 1; // consume opening quote
        let mut out = String::new();
        loop {
            let byte = self
                .peek()
                .ok_or_else(|| ViewError::Invalid("unterminated JSON string".into()))?;
            match byte {
                b'"' => {
                    self.pos += 1;
                    return Ok(out);
                }
                b'\\' => {
                    self.pos += 1;
                    let escape = self
                        .peek()
                        .ok_or_else(|| ViewError::Invalid("truncated JSON escape".into()))?;
                    self.pos += 1;
                    match escape {
                        b'"' => out.push('"'),
                        b'\\' => out.push('\\'),
                        b'/' => out.push('/'),
                        b'b' => out.push('\u{0008}'),
                        b'f' => out.push('\u{000C}'),
                        b'n' => out.push('\n'),
                        b'r' => out.push('\r'),
                        b't' => out.push('\t'),
                        b'u' => self.parse_unicode_escape(&mut out)?,
                        _ => {
                            return Err(ViewError::Invalid(
                                "invalid escape sequence in JSON string".into(),
                            ))
                        }
                    }
                }
                _ => {
                    let remainder = std::str::from_utf8(&self.bytes[self.pos..]).map_err(|_| {
                        ViewError::Invalid("invalid UTF-8 in JSON string".into())
                    })?;
                    let ch = remainder.chars().next().ok_or_else(|| {
                        ViewError::Invalid("unterminated JSON string".into())
                    })?;
                    out.push(ch);
                    self.pos += ch.len_utf8();
                }
            }
        }
    }

    fn parse_unicode_escape(&mut self, out: &mut String) -> ViewResult<()> {
        let high = self.parse_hex4()?;
        if (0xD800..=0xDBFF).contains(&high) {
            // Try to consume a low surrogate that follows as `\uXXXX`.
            if self.peek() == Some(b'\\') && self.bytes.get(self.pos + 1) == Some(&b'u') {
                self.pos += 2;
                let low = self.parse_hex4()?;
                if (0xDC00..=0xDFFF).contains(&low) {
                    let code = 0x10000 + ((high - 0xD800) << 10) + (low - 0xDC00);
                    out.push(char::from_u32(code).unwrap_or('\u{FFFD}'));
                } else {
                    out.push('\u{FFFD}');
                }
            } else {
                out.push('\u{FFFD}');
            }
        } else {
            out.push(char::from_u32(high).unwrap_or('\u{FFFD}'));
        }
        Ok(())
    }

    fn parse_hex4(&mut self) -> ViewResult<u32> {
        if self.pos + 4 > self.bytes.len() {
            return Err(ViewError::Invalid("truncated \\u escape".into()));
        }
        let hex = std::str::from_utf8(&self.bytes[self.pos..self.pos + 4])
            .map_err(|_| ViewError::Invalid("invalid \\u escape".into()))?;
        let value = u32::from_str_radix(hex, 16)
            .map_err(|_| ViewError::Invalid("invalid \\u escape".into()))?;
        self.pos += 4;
        Ok(value)
    }

    fn parse_number(&mut self) -> ViewResult<Json> {
        let start = self.pos;
        if self.peek() == Some(b'-') {
            self.pos += 1;
        }
        while let Some(byte) = self.peek() {
            if byte.is_ascii_digit() || matches!(byte, b'.' | b'e' | b'E' | b'+' | b'-') {
                self.pos += 1;
            } else {
                break;
            }
        }
        let text = std::str::from_utf8(&self.bytes[start..self.pos])
            .map_err(|_| ViewError::Invalid("invalid number".into()))?;
        let number = text
            .parse::<f64>()
            .map_err(|_| ViewError::Invalid(format!("invalid JSON number `{text}`")))?;
        Ok(Json::Number(number))
    }

    fn expect_literal(&mut self, literal: &str) -> ViewResult<()> {
        if self.bytes[self.pos..].starts_with(literal.as_bytes()) {
            self.pos += literal.len();
            Ok(())
        } else {
            Err(ViewError::Invalid("invalid JSON literal".into()))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_view_documents() {
        let filter = parse_json("{\"all\":[{\"field\":\"type\",\"eq\":\"task\"}]}").unwrap();
        assert_eq!(
            filter
                .get("all")
                .and_then(|v| v.as_array())
                .map(|a| a.len()),
            Some(1)
        );

        let sort = parse_json("[{\"field\":\"sort\",\"dir\":\"asc\"}]").unwrap();
        assert_eq!(sort.as_array().map(|a| a.len()), Some(1));

        assert_eq!(parse_json("null").unwrap(), Json::Null);
        assert_eq!(parse_json("true").unwrap(), Json::Bool(true));
        assert_eq!(parse_json("\"a\\u0041\"").unwrap(), Json::String("aA".into()));
        assert!(parse_json("{bad}").is_err());
    }
}
