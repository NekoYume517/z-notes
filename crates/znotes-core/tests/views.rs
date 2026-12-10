//! Integration tests for the property (attribute) system and saved multi-views.
//!
//! Covers the N33 contract end to end against a real migrated SQLite database:
//! * the eight attribute types validate their storage values;
//! * view definitions round-trip through create/list/update/delete;
//! * [`view::query_view`] applies `filter`, `sort` and `group_by`.

use rusqlite::{params, Connection};
use tempfile::tempdir;
use znotes_core::db::{self, open_db, view};

/// Open a freshly migrated database under a temporary vault.
fn temp_db() -> (tempfile::TempDir, Connection) {
    let dir = tempdir().unwrap();
    let conn = open_db(dir.path().join(".znotes").join("index.db")).unwrap();
    (dir, conn)
}

fn insert_node(conn: &Connection, node_type: &str, title: &str, sort: i64) -> i64 {
    conn.execute(
        "INSERT INTO nodes (uid, type, title, sort) VALUES (?1, ?2, ?3, ?4)",
        params![db::new_uid(), node_type, title, sort],
    )
    .unwrap();
    conn.last_insert_rowid()
}

#[test]
fn all_contract_attribute_types_are_accepted() {
    for attr_type in view::ATTRIBUTE_TYPES {
        assert!(
            view::validate_attribute_type(attr_type).is_ok(),
            "`{attr_type}` should be a valid attribute type"
        );
    }
    assert_eq!(view::ATTRIBUTE_TYPES.len(), 8);
    assert!(view::validate_attribute_type("gallery").is_err());
    assert!(view::validate_attribute_type("").is_err());
}

/// One `(raw value, expected acceptance)` case for an attribute type.
type AttributeValueCase = (&'static str, bool);

/// One `(attribute type, select options, value cases)` row exercised by the
/// per-type validator.
type AttributeTypeCase = (
    &'static str,
    &'static [&'static str],
    &'static [AttributeValueCase],
);

#[test]
fn attribute_values_are_validated_per_type() {
    let (_dir, conn) = temp_db();
    let node = insert_node(&conn, "page", "Task", 0);

    let cases: &[AttributeTypeCase] = &[
        ("text", &[], &[("anything", true)]),
        ("number", &[], &[("42", true), ("3.14", true), ("abc", false)]),
        (
            "date",
            &[],
            &[("2024-05-20", true), ("2024-13-01", false), ("nope", false)],
        ),
        (
            "checkbox",
            &[],
            &[("true", true), ("false", true), ("0", true), ("maybe", false)],
        ),
        ("url", &[], &[("https://a.b/c", true), ("not a url", false)]),
        ("relation", &[], &[("7", true), ("abc", false)]),
        (
            "select",
            &["todo", "done"],
            &[("todo", true), ("done", true), ("blocked", false)],
        ),
        (
            "multiselect",
            &["todo", "done"],
            &[
                ("[\"todo\",\"done\"]", true),
                ("[\"todo\",\"bad\"]", false),
                ("\"todo\"", false),
            ],
        ),
    ];

    for (attr_type, options, values) in cases {
        let options: Vec<String> = options.iter().map(|s| s.to_string()).collect();
        let attribute = view::create_attribute(
            &conn,
            &format!("{attr_type}_field"),
            attr_type,
            &options,
        )
        .unwrap();
        assert_eq!(attribute.attr_type, *attr_type);

        for (raw, should_pass) in *values {
            let result = view::set_attribute_value(
                &conn,
                node,
                attribute.id,
                Some(*raw),
            );
            assert_eq!(
                result.is_ok(),
                *should_pass,
                "type `{attr_type}` value `{raw}`: expected pass={should_pass}, got {result:?}"
            );
        }

        // Clearing a value is always allowed.
        assert!(view::set_attribute_value(&conn, node, attribute.id, None).is_ok());
    }
}

#[test]
fn unknown_attribute_type_is_rejected() {
    let (_dir, conn) = temp_db();
    let err = view::create_attribute(&conn, "weird", "lookup", &[]);
    assert!(matches!(err, Err(view::ViewError::Invalid(_))));
}

#[test]
fn attribute_value_upsert_and_read() {
    let (_dir, conn) = temp_db();
    let node = insert_node(&conn, "task", "Write docs", 0);
    let priority = view::create_attribute(&conn, "priority", "number", &[]).unwrap();

    view::set_attribute_value(&conn, node, priority.id, Some("1")).unwrap();
    view::set_attribute_value(&conn, node, priority.id, Some("5")).unwrap();

    let values = view::node_values(&conn, node).unwrap();
    assert_eq!(values, vec![(priority.id, Some("5".to_string()))]);
}

#[test]
fn views_crud_roundtrip() {
    let (_dir, conn) = temp_db();

    let mut input = view::ViewInput::new("All tasks", "table");
    input.filter = Some("{\"all\":[{\"field\":\"type\",\"eq\":\"task\"}]}".to_string());
    input.sort = Some("[{\"field\":\"sort\",\"dir\":\"asc\"}]".to_string());
    input.group_by = Some("{\"field\":\"status\"}".to_string());
    let created = view::create_view(&conn, &input).unwrap();
    assert_eq!(created.name, "All tasks");
    assert_eq!(created.view_type, "table");
    assert_eq!(created.uid.len(), 32);
    assert!(created.filter.contains("\"all\""));

    let listed = view::list_views(&conn).unwrap();
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0].id, created.id);

    let found = view::get_view(&conn, created.id).unwrap().unwrap();
    assert_eq!(found, created);

    let mut update = view::ViewInput::new("Board of tasks", "board");
    update.group_by = Some("{\"field\":\"status\"}".to_string());
    let updated = view::update_view(&conn, created.id, &update).unwrap();
    assert_eq!(updated.name, "Board of tasks");
    assert_eq!(updated.view_type, "board");
    // Defaults were re-applied for the unset documents.
    assert_eq!(updated.filter, "{}");
    assert_eq!(updated.sort, "[]");

    assert!(view::delete_view(&conn, created.id).unwrap());
    assert!(!view::delete_view(&conn, created.id).unwrap());
    assert!(view::get_view(&conn, created.id).unwrap().is_none());

    assert!(matches!(
        view::update_view(&conn, 9_999, &view::ViewInput::new("x", "list")),
        Err(view::ViewError::NotFound(_))
    ));
}

#[test]
fn view_type_and_documents_are_validated() {
    let (_dir, conn) = temp_db();

    assert!(matches!(
        view::create_view(&conn, &view::ViewInput::new("bad", "gallery")),
        Err(view::ViewError::Invalid(_))
    ));

    let mut malformed = view::ViewInput::new("broken", "table");
    malformed.filter = Some("{not json}".to_string());
    assert!(matches!(
        view::create_view(&conn, &malformed),
        Err(view::ViewError::Invalid(_))
    ));

    assert!(matches!(
        view::create_view(&conn, &view::ViewInput::new("", "table")),
        Err(view::ViewError::Invalid(_))
    ));
}

#[test]
fn query_view_filters_sorts_and_projects_columns() {
    let (_dir, conn) = temp_db();

    let priority = view::create_attribute(&conn, "priority", "number", &[]).unwrap();
    let status = view::create_attribute(
        &conn,
        "status",
        "select",
        &["todo".to_string(), "done".to_string()],
    )
    .unwrap();

    let a = insert_node(&conn, "task", "Alpha", 0);
    let b = insert_node(&conn, "task", "Bravo", 1);
    let c = insert_node(&conn, "task", "Charlie", 2);
    let _page = insert_node(&conn, "page", "Not a task", 3);

    view::set_attribute_value(&conn, a, priority.id, Some("3")).unwrap();
    view::set_attribute_value(&conn, b, priority.id, Some("9")).unwrap();
    view::set_attribute_value(&conn, c, priority.id, Some("1")).unwrap();
    view::set_attribute_value(&conn, a, status.id, Some("todo")).unwrap();
    view::set_attribute_value(&conn, b, status.id, Some("todo")).unwrap();
    view::set_attribute_value(&conn, c, status.id, Some("done")).unwrap();

    let mut input = view::ViewInput::new("Open tasks by priority", "table");
    input.filter =
        Some("{\"all\":[{\"field\":\"type\",\"eq\":\"task\"},{\"field\":\"status\",\"eq\":\"todo\"}]}".to_string());
    input.sort = Some("[{\"field\":\"priority\",\"dir\":\"desc\"}]".to_string());
    let saved = view::create_view(&conn, &input).unwrap();

    let result = view::query_view(&conn, saved.id).unwrap();
    assert_eq!(result.view.id, saved.id);
    // Two attribute columns are exposed in name order: priority then status.
    assert_eq!(
        result.columns.iter().map(|c| c.name.as_str()).collect::<Vec<_>>(),
        vec!["priority", "status"]
    );
    // Only the two "todo" tasks survive, sorted by priority descending: Bravo(9), Alpha(3).
    let titles: Vec<&str> = result.rows.iter().map(|r| r.node.title.as_str()).collect();
    assert_eq!(titles, vec!["Bravo", "Alpha"]);

    // Each row carries a value for every column.
    let row_b = result
        .rows
        .iter()
        .find(|r| r.node.title == "Bravo")
        .unwrap();
    let pri = row_b
        .values
        .iter()
        .find(|v| v.attribute_id == priority.id)
        .unwrap();
    assert_eq!(pri.value.as_deref(), Some("9"));
}

#[test]
fn query_view_groups_rows_for_boards() {
    let (_dir, conn) = temp_db();

    let status = view::create_attribute(
        &conn,
        "status",
        "select",
        &["todo".to_string(), "doing".to_string(), "done".to_string()],
    )
    .unwrap();
    let todo1 = insert_node(&conn, "task", "T1", 0);
    let done1 = insert_node(&conn, "task", "D1", 1);
    let todo2 = insert_node(&conn, "task", "T2", 2);
    let doing1 = insert_node(&conn, "task", "G1", 3);

    view::set_attribute_value(&conn, todo1, status.id, Some("todo")).unwrap();
    view::set_attribute_value(&conn, done1, status.id, Some("done")).unwrap();
    view::set_attribute_value(&conn, todo2, status.id, Some("todo")).unwrap();
    view::set_attribute_value(&conn, doing1, status.id, Some("doing")).unwrap();

    let mut input = view::ViewInput::new("Board by status", "board");
    input.group_by = Some("{\"field\":\"status\"}".to_string());
    let saved = view::create_view(&conn, &input).unwrap();

    let result = view::query_view(&conn, saved.id).unwrap();
    assert_eq!(result.rows.len(), 4);
    // Groups are ordered lexically by key: doing < done < todo.
    let groups: Vec<Option<&str>> = result.rows.iter().map(|r| r.group.as_deref()).collect();
    assert_eq!(
        groups,
        vec![Some("doing"), Some("done"), Some("todo"), Some("todo")]
    );
}

#[test]
fn query_view_with_empty_filter_returns_all_live_nodes() {
    let (_dir, conn) = temp_db();
    insert_node(&conn, "task", "One", 0);
    insert_node(&conn, "page", "Two", 1);

    let saved = view::create_view(&conn, &view::ViewInput::new("Everything", "list")).unwrap();
    let result = view::query_view(&conn, saved.id).unwrap();
    assert_eq!(result.rows.len(), 2);
}

#[test]
fn query_missing_view_is_not_found() {
    let (_dir, conn) = temp_db();
    assert!(matches!(
        view::query_view(&conn, 12_345),
        Err(view::ViewError::NotFound(_))
    ));
}

#[test]
fn query_any_filter_matches_union() {
    let (_dir, conn) = temp_db();
    insert_node(&conn, "task", "A", 0);
    insert_node(&conn, "page", "B", 1);
    insert_node(&conn, "folder", "C", 2);

    let mut input = view::ViewInput::new("Tasks or pages", "list");
    input.filter =
        Some("{\"any\":[{\"field\":\"type\",\"eq\":\"task\"},{\"field\":\"type\",\"eq\":\"page\"}]}".to_string());
    let saved = view::create_view(&conn, &input).unwrap();

    let result = view::query_view(&conn, saved.id).unwrap();
    let titles: Vec<&str> = result.rows.iter().map(|r| r.node.title.as_str()).collect();
    assert_eq!(titles, vec!["A", "B"]);
}
