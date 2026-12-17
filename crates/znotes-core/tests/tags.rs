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
use znotes_core::db::block::BlockInput;
use znotes_core::db::{self, open_db};
use znotes_core::tags::{self, TagRegistry};
use znotes_core::{note, recovery};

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

/* -------------------------------------------------------------------------- */
/* Inline `#tag` extraction (N79)                                              */
/* -------------------------------------------------------------------------- */

#[test]
fn extracts_basic_hierarchical_and_cjk_tags() {
    assert_eq!(
        tags::extract_inline_tags("记录一下 #工作 和 #work/projects"),
        vec!["工作".to_string(), "work/projects".to_string()]
    );
    // Underscores and digits are part of the body.
    assert_eq!(
        tags::extract_inline_tags("#v2_beta 与 #a/b_c/d2"),
        vec!["v2_beta".to_string(), "a/b_c/d2".to_string()]
    );
    // Line-start `#` qualifies; a following `#` does not (heading).
    assert_eq!(
        tags::extract_inline_tags("#tag\n正文"),
        vec!["tag".to_string()]
    );
    // Deduplicated in first-seen order.
    assert_eq!(
        tags::extract_inline_tags("#a #b #a"),
        vec!["a".to_string(), "b".to_string()]
    );
    // Trailing punctuation terminates a tag; a dangling slash is trimmed.
    assert_eq!(
        tags::extract_inline_tags("#工作，结束 #note/ "),
        vec!["工作".to_string(), "note".to_string()]
    );
}

#[test]
fn ignores_headings_and_requires_a_word_boundary() {
    // ATX headings are not tags.
    assert!(tags::extract_inline_tags("## 标题\n### 三级").is_empty());
    assert!(tags::extract_inline_tags("# 带空格的标题").is_empty());
    // `#` glued to a preceding word is not a boundary.
    assert!(tags::extract_inline_tags("abc#def").is_empty());
    assert!(tags::extract_inline_tags("(括号)#x").is_empty());
    // Only whitespace precedes a real tag.
    assert_eq!(
        tags::extract_inline_tags("前缀\t#真正的"),
        vec!["真正的".to_string()]
    );
}

#[test]
fn ignores_pure_numbers_and_url_fragments() {
    // A purely numeric body is not a tag.
    assert!(tags::extract_inline_tags("#123 #456").is_empty());
    // Mixed alphanumeric is fine, though.
    assert_eq!(
        tags::extract_inline_tags("#123abc"),
        vec!["123abc".to_string()]
    );
    // URL fragments have a non-whitespace character before `#`.
    assert!(tags::extract_inline_tags("见 https://example.com/page#section").is_empty());
    assert!(tags::extract_inline_tags("mailto:a#b").is_empty());
}

#[test]
fn ignores_fenced_code_blocks_and_inline_code() {
    let fenced = "正文 #before\n```rust\nlet x = #notatag;\n#alsonot\n```\n尾部 #after";
    assert_eq!(
        tags::extract_inline_tags(fenced),
        vec!["before".to_string(), "after".to_string()]
    );

    // Tilde fences work the same way.
    let tildes = "~~~\n#nope\n~~~\n#yes";
    assert_eq!(
        tags::extract_inline_tags(tildes),
        vec!["yes".to_string()]
    );

    // Inline code spans hide their `#`.
    assert_eq!(
        tags::extract_inline_tags("行内 `#隐藏` 之后 #可见"),
        vec!["可见".to_string()]
    );
    // A multi-backtick span can contain a single backtick and still hide `#`.
    assert_eq!(
        tags::extract_inline_tags("``a ` #b`` #c"),
        vec!["c".to_string()]
    );
    // An unclosed backtick is literal text, so the tag survives.
    assert_eq!(
        tags::extract_inline_tags("半个 ` 反引号 #kept"),
        vec!["kept".to_string()]
    );
}

/* -------------------------------------------------------------------------- */
/* Save-time synchronisation (N79)                                             */
/* -------------------------------------------------------------------------- */

fn note_with_body(conn: &Connection, body: &str) -> i64 {
    note::create_note(conn, None, "N", Some(body)).unwrap().node.id
}

#[test]
fn saving_a_note_syncs_inline_tags_into_assignments() {
    let (_dir, conn) = temp_db();
    let id = note_with_body(&conn, "");

    // The block save is the editor's real write path.
    note::save_note(
        &conn,
        id,
        &[BlockInput::new(None, "paragraph", 0, "带着 #工作 与 #work/projects 保存")],
    )
    .unwrap();
    assert_eq!(
        tags::note_tags(&conn, id).unwrap(),
        vec!["工作".to_string(), "work/projects".to_string()]
    );

    // Saving a body without the tags unassociates them.
    note::save_note(&conn, id, &[BlockInput::new(None, "paragraph", 0, "没有标签")]).unwrap();
    assert!(tags::note_tags(&conn, id).unwrap().is_empty());
}

#[test]
fn save_note_body_syncs_inline_tags_and_reuses_definitions() {
    let (_dir, conn) = temp_db();
    let id = note_with_body(&conn, "");

    recovery::save_note_body(&conn, id, "第一段 #life\n第二段 #life", None).unwrap();
    // Duplicate inline occurrences collapse to a single assignment.
    assert_eq!(tags::note_tags(&conn, id).unwrap(), vec!["life".to_string()]);

    // Re-saving the same inline tag reuses the assignment, never duplicating it.
    recovery::save_note_body(&conn, id, "仍然 #life", None).unwrap();
    assert_eq!(tags::note_tags(&conn, id).unwrap(), vec!["life".to_string()]);

    // A purely inline tag is unassigned once its `#` reference disappears.
    recovery::save_note_body(&conn, id, "现在没有标签了", None).unwrap();
    assert!(tags::note_tags(&conn, id).unwrap().is_empty());
}

/* -------------------------------------------------------------------------- */
/* Panel tags survive saves (N79 rework)                                      */
/* -------------------------------------------------------------------------- */

#[test]
fn manual_tag_survives_a_save_of_untagged_body() {
    let (_dir, conn) = temp_db();
    let id = note_with_body(&conn, "");
    tags::assign_tag(&conn, id, "工作").unwrap();

    // Saving a body with no inline tag must not clear the panel-set tag.
    recovery::save_note_body(&conn, id, "正文里没有任何井号标签", None).unwrap();
    assert_eq!(tags::note_tags(&conn, id).unwrap(), vec!["工作".to_string()]);

    // A second autosave through the block path is equally harmless.
    note::save_note(&conn, id, &[BlockInput::new(None, "paragraph", 0, "还是没标签")]).unwrap();
    assert_eq!(tags::note_tags(&conn, id).unwrap(), vec!["工作".to_string()]);
}

#[test]
fn manual_tag_with_a_same_name_inline_reference_stays_single() {
    let (_dir, conn) = temp_db();
    let id = note_with_body(&conn, "");
    tags::assign_tag(&conn, id, "工作").unwrap();

    // The body now also mentions `#工作`: still exactly one assignment.
    recovery::save_note_body(&conn, id, "带着 #工作 的正文", None).unwrap();
    assert_eq!(tags::note_tags(&conn, id).unwrap(), vec!["工作".to_string()]);

    // Removing it from the body keeps it, because the panel pinned it.
    recovery::save_note_body(&conn, id, "又没有了", None).unwrap();
    assert_eq!(tags::note_tags(&conn, id).unwrap(), vec!["工作".to_string()]);
}

#[test]
fn manual_tag_added_after_inline_stays_when_body_drops_it() {
    let (_dir, conn) = temp_db();
    let id = note_with_body(&conn, "");

    // Tag appears inline first ...
    recovery::save_note_body(&conn, id, "先是 #工作", None).unwrap();
    assert_eq!(tags::note_tags(&conn, id).unwrap(), vec!["工作".to_string()]);

    // ... then the user also pins it from the tag panel ...
    tags::assign_tag(&conn, id, "工作").unwrap();

    // ... and finally deletes the `#工作` reference from the body.
    recovery::save_note_body(&conn, id, "改完后没有标签", None).unwrap();

    // The panel assignment must not disappear on save.
    assert_eq!(tags::note_tags(&conn, id).unwrap(), vec!["工作".to_string()]);
}

#[test]
fn new_inline_tag_is_registered_in_list_tags() {
    let (dir, conn) = temp_db();
    let id = note_with_body(&conn, "");
    let db_path = dir.path().join(".znotes").join("index.db");

    recovery::save_note_body(&conn, id, "写一个新标签 #全新/子标签", None).unwrap();

    // The assignment exists ...
    assert_eq!(
        tags::note_tags(&conn, id).unwrap(),
        vec!["全新/子标签".to_string()]
    );

    // ... and the definition is now in tags.json, so `list_tags` sees it.
    let registry = TagRegistry::load(tags::tags_path_for_db(&db_path)).unwrap();
    assert!(
        registry.paths().iter().any(|path| path == "全新/子标签"),
        "list_tags source (tags.json) should contain the inline tag, got {:?}",
        registry.paths()
    );

    // The implicit parent is part of the flattened tree too.
    let paths: Vec<String> = registry
        .flat_tree(&HashMap::new())
        .into_iter()
        .map(|entry| entry.path)
        .collect();
    assert!(paths.contains(&"全新".to_string()), "got {:?}", paths);
}

#[test]
fn inline_tag_definition_is_not_duplicated_and_keeps_its_colour() {
    let (dir, conn) = temp_db();
    let id = note_with_body(&conn, "");
    let registry_path = tags::tags_path_for_db(dir.path().join(".znotes").join("index.db"));

    // Pre-define the tag with a colour, as `create_tag` would.
    let mut registry = TagRegistry::new();
    registry.create("work", Some("#ff0000".into())).unwrap();
    registry.save(&registry_path).unwrap();

    // Two saves mentioning `#work` must reuse the definition, not add a second.
    recovery::save_note_body(&conn, id, "#work 第一次", None).unwrap();
    recovery::save_note_body(&conn, id, "#work 第二次", None).unwrap();

    let loaded = TagRegistry::load(&registry_path).unwrap();
    assert_eq!(loaded.paths(), vec!["work".to_string()]);
    assert_eq!(loaded.color_of("work"), Some("#ff0000"));
}

#[test]
fn sync_only_touches_the_saved_note() {
    let (_dir, conn) = temp_db();
    let one = note_with_body(&conn, "");
    let two = note_with_body(&conn, "");

    note::save_note(&conn, one, &[BlockInput::new(None, "paragraph", 0, "#one")]).unwrap();
    // The other note keeps its own (empty) tag set.
    assert_eq!(tags::note_tags(&conn, one).unwrap(), vec!["one".to_string()]);
    assert!(tags::note_tags(&conn, two).unwrap().is_empty());
}



#[test]
fn cross_filter_any_matches_the_union_of_selected_tags() {
    let (_dir, conn) = temp_db();
    let a = insert_node(&conn, None, "note", "a");
    let b = insert_node(&conn, None, "note", "b");
    let c = insert_node(&conn, None, "note", "c");
    let d = insert_node(&conn, None, "note", "d");
    tags::assign_tag(&conn, a, "work").unwrap();
    tags::assign_tag(&conn, b, "life").unwrap();
    tags::assign_tag(&conn, c, "work").unwrap();
    tags::assign_tag(&conn, c, "life").unwrap();
    let _ = d;

    let any = tags::cross_filter_with_mode(
        &conn,
        &["work".into(), "life".into()],
        None,
        tags::TagMatchMode::Any,
    )
    .unwrap();
    assert_eq!(any, vec![a, b, c]);

    // AND stays the default for the existing wrapper.
    let all = tags::cross_filter(&conn, &["work".into(), "life".into()], None).unwrap();
    assert_eq!(all, vec![c]);

    // Empty selection matches every note in scope under either mode.
    let any_empty =
        tags::cross_filter_with_mode(&conn, &[], None, tags::TagMatchMode::Any).unwrap();
    assert_eq!(any_empty, vec![a, b, c, d]);
    let all_empty = tags::cross_filter(&conn, &[], None).unwrap();
    assert_eq!(all_empty, vec![a, b, c, d]);
}
