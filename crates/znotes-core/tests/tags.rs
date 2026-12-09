//! Integration tests for the N18 tag system.
//!
//! Covers the contract end to end:
//! * hierarchical tags build a tree by path (with implicit parents);
//! * `tags.json` round-trips tag definitions and colours;
//! * note frontmatter `tags:` is read and rewritten without disturbing the rest
//!   of the document;
//! * assignments persist in the database (`tags` multiselect attribute);
//! * [`tags::cross_filter`] intersects a tag selection with a folder subtree and
//!   inherits descendants;
//! * a 1000-tag / 1000-note cross-filter stays well under 50 ms.

use std::collections::HashMap;
use std::time::Instant;

use rusqlite::{params, Connection};
use tempfile::tempdir;
use znotes_core::db::{self, open_db};
use znotes_core::tags::{self, TagRegistry};

/// Open a freshly migrated database under a temporary vault.
fn temp_db() -> (tempfile::TempDir, Connection) {
    let dir = tempdir().unwrap();
    let conn = open_db(dir.path().join(".znotes").join("index.db")).unwrap();
    (dir, conn)
}

fn insert_node(conn: &Connection, parent: Option<i64>, node_type: &str, title: &str) -> i64 {
    conn.execute(
        "INSERT INTO nodes (uid, parent_id, type, title, sort) VALUES (?1, ?2, ?3, ?4, 0)",
        params![db::new_uid(), parent, node_type, title],
    )
    .unwrap();
    conn.last_insert_rowid()
}

#[test]
fn builds_a_hierarchical_tree_from_paths() {
    let mut registry = TagRegistry::new();
    // Only leaf tags are declared; parents must appear implicitly.
    registry.create("work/projects/z-notes", None).unwrap();
    registry.create("life", Some("#22c55e".into())).unwrap();
    registry.create("work", Some("#3b82f6".into())).unwrap();

    let tree = registry.tree();
    let names: Vec<&str> = tree.iter().map(|node| node.name.as_str()).collect();
    assert_eq!(names, vec!["life", "work"]);
    let work = tree.iter().find(|node| node.name == "work").unwrap();
    assert_eq!(work.color.as_deref(), Some("#3b82f6"));
    assert_eq!(work.children.len(), 1);
    assert_eq!(work.children[0].path, "work/projects");
    assert_eq!(work.children[0].children[0].name, "z-notes");

    let mut counts = HashMap::new();
    counts.insert("work".to_string(), 3);
    let flat = registry.flat_tree(&counts);
    let rows: Vec<(String, i32, i64)> = flat
        .iter()
        .map(|entry| (entry.path.clone(), entry.depth, entry.count))
        .collect();
    assert_eq!(
        rows,
        vec![
            ("life".to_string(), 0, 0),
            ("work".to_string(), 0, 3),
            ("work/projects".to_string(), 1, 0),
            ("work/projects/z-notes".to_string(), 2, 0),
        ]
    );
}

#[test]
fn normalises_and_rejects_bad_paths() {
    assert_eq!(tags::normalize_tag(" work / projects ").unwrap(), "work/projects");
    assert!(tags::normalize_tag("").is_err());
    assert!(tags::normalize_tag("a//b").is_err());
    assert!(tags::normalize_tag("a,b").is_err());
    assert!(tags::tag_matches("work", "work/projects"));
    assert!(tags::tag_matches("work", "work"));
    assert!(!tags::tag_matches("work", "workshop"));
}

#[test]
fn registry_round_trips_through_tags_json() {
    let dir = tempdir().unwrap();
    let path = dir.path().join(".znotes").join("tags.json");

    let mut registry = TagRegistry::new();
    registry.create("work", Some("#ff0000".into())).unwrap();
    registry.create("work/urgent", None).unwrap();
    registry.save(&path).unwrap();

    let loaded = TagRegistry::load(&path).unwrap();
    assert_eq!(loaded.paths(), vec!["work", "work/urgent"]);
    assert_eq!(loaded.color_of("work"), Some("#ff0000"));
    assert_eq!(loaded.color_of("work/urgent"), None);

    // Missing file is an empty catalogue, not an error.
    let missing = TagRegistry::load(dir.path().join("nope.json")).unwrap();
    assert!(missing.paths().is_empty());
}

#[test]
fn renames_and_deletes_whole_subtrees() {
    let mut registry = TagRegistry::new();
    registry.create("a", None).unwrap();
    registry.create("a/b", None).unwrap();
    registry.create("a/b/c", None).unwrap();
    registry.create("z", None).unwrap();

    let mapping = registry.rename("a", "x").unwrap();
    assert!(mapping.contains(&("a".to_string(), "x".to_string())));
    assert!(mapping.contains(&("a/b/c".to_string(), "x/b/c".to_string())));
    assert_eq!(registry.paths(), vec!["x", "x/b", "x/b/c", "z"]);

    let removed = registry.delete("x/b").unwrap();
    assert_eq!(removed, vec!["x/b".to_string(), "x/b/c".to_string()]);
    assert_eq!(registry.paths(), vec!["x", "z"]);

    assert!(registry.delete("missing").is_err());
}

#[test]
fn reads_and_rewrites_frontmatter_tags_only() {
    let document = "---\ntitle: 周报\ntags: [old, stale]\naliases: [x]\n---\n# Body\nText\n";
    assert_eq!(tags::read_note_tags(document), vec!["old", "stale"]);

    let updated =
        tags::write_note_tags(document, &["work".into(), "work/x".into()]).unwrap();
    assert_eq!(tags::read_note_tags(&updated), vec!["work", "work/x"]);
    assert!(updated.contains("title: 周报"));
    assert!(updated.contains("aliases: [x]"));
    assert!(updated.contains("# Body"));
    assert!(!updated.contains("stale"));

    // A YAML block sequence is replaced as a unit.
    let block = "---\ntags:\n  - a\n  - b\ntitle: t\n---\nbody";
    let updated = tags::write_note_tags(block, &["c".into()]).unwrap();
    assert_eq!(tags::read_note_tags(&updated), vec!["c"]);
    assert!(updated.contains("title: t"));
    assert!(!updated.contains("- a"));

    // A document without frontmatter gets one created.
    let fresh = tags::write_note_tags("# hi", &["z".into()]).unwrap();
    assert!(fresh.starts_with("---\ntags: [z]\n---\n# hi"));
    assert_eq!(tags::read_note_tags(&fresh), vec!["z"]);
}

#[test]
fn assigns_and_unassigns_tags_on_notes() {
    let (_dir, conn) = temp_db();
    let note = insert_node(&conn, None, "note", "N");

    assert!(tags::note_tags(&conn, note).unwrap().is_empty());
    let after = tags::assign_tag(&conn, note, "work/projects").unwrap();
    assert_eq!(after, vec!["work/projects"]);
    // Idempotent.
    let after = tags::assign_tag(&conn, note, "work/projects").unwrap();
    assert_eq!(after, vec!["work/projects"]);
    tags::assign_tag(&conn, note, "life").unwrap();
    assert_eq!(
        tags::note_tags(&conn, note).unwrap(),
        vec!["work/projects", "life"]
    );

    let after = tags::unassign_tag(&conn, note, "life").unwrap();
    assert_eq!(after, vec!["work/projects"]);
    tags::unassign_tag(&conn, note, "work/projects").unwrap();
    assert!(tags::note_tags(&conn, note).unwrap().is_empty());

    // Assigning to a missing note is a NotFound error.
    assert!(matches!(
        tags::assign_tag(&conn, 9999, "x"),
        Err(tags::TagError::NotFound(_))
    ));
}

#[test]
fn cross_filters_tags_against_a_folder_subtree() {
    let (_dir, conn) = temp_db();
    let root_note = insert_node(&conn, None, "note", "root");
    let folder_a = insert_node(&conn, None, "folder", "A");
    let folder_b = insert_node(&conn, None, "folder", "B");
    let note_a = insert_node(&conn, Some(folder_a), "note", "a");
    let note_b = insert_node(&conn, Some(folder_b), "note", "b");
    let nested_folder = insert_node(&conn, Some(folder_a), "folder", "A/nested");
    let nested_note = insert_node(&conn, Some(nested_folder), "note", "deep");

    tags::assign_tag(&conn, root_note, "work").unwrap();
    tags::assign_tag(&conn, note_a, "work/projects").unwrap();
    tags::assign_tag(&conn, note_b, "work/projects/z-notes").unwrap();
    tags::assign_tag(&conn, nested_note, "life").unwrap();

    // Inherited match: `work` also matches its descendants.
    let mut all_work = tags::cross_filter(&conn, &["work".into()], None).unwrap();
    all_work.sort_unstable();
    assert_eq!(all_work, vec![root_note, note_a, note_b]);

    // `work/projects` excludes the root note tagged only `work`.
    let projects = tags::cross_filter(&conn, &["work/projects".into()], None).unwrap();
    assert_eq!(projects, vec![note_a, note_b]);

    // Folder scoping, including a nested subtree.
    assert_eq!(
        tags::cross_filter(&conn, &["work".into()], Some(folder_a)).unwrap(),
        vec![note_a]
    );
    assert_eq!(
        tags::cross_filter(&conn, &["work/projects".into()], Some(folder_b)).unwrap(),
        vec![note_b]
    );

    // A deeper note tagged only `life` is not matched by `work`.
    assert!(tags::cross_filter(&conn, &["work".into()], Some(nested_folder))
        .unwrap()
        .is_empty());

    // Empty tag selection lists every note in scope.
    let in_a = tags::cross_filter(&conn, &[], Some(folder_a)).unwrap();
    assert_eq!(in_a, vec![note_a, nested_note]);

    // Multiple selected tags are ANDed.
    tags::assign_tag(&conn, note_a, "life").unwrap();
    let both = tags::cross_filter(&conn, &["work/projects".into(), "life".into()], None).unwrap();
    assert_eq!(both, vec![note_a]);
}

#[test]
fn cross_filter_scales_to_a_thousand_tags() {
    let (_dir, mut conn) = temp_db();
    let tag_count = 1000;
    let note_count = 1000;

    // Build 1000 notes in one transaction, each tagged with one of 1000 tags.
    let tx = conn.transaction().unwrap();
    let mut note_ids = Vec::with_capacity(note_count);
    for index in 0..note_count {
        tx.execute(
            "INSERT INTO nodes (uid, parent_id, type, title, sort) VALUES (?1, NULL, 'note', ?2, 0)",
            params![db::new_uid(), format!("note-{index}")],
        )
        .unwrap();
        note_ids.push(tx.last_insert_rowid());
    }
    tx.commit().unwrap();

    for (index, note) in note_ids.iter().enumerate() {
        let tag = format!("topic/sub{}", index % tag_count);
        tags::assign_tag(&conn, *note, &tag).unwrap();
    }

    let started = Instant::now();
    let hits = tags::cross_filter(&conn, &["topic".into()], None).unwrap();
    let elapsed = started.elapsed();

    assert_eq!(hits.len(), note_count);
    assert!(
        elapsed.as_millis() < 50,
        "cross_filter over 1000 tags took {elapsed:?} (must be < 50ms)"
    );
}
