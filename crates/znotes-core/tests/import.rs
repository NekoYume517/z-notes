//! Integration tests for importing a Markdown tree (N82 rework).
//!
//! These cover the new path guard and the empty-source diagnostic:
//!
//! * the vault root, `notes/`, `.znotes/` and the default `export/` directory
//!   are refused as import sources (importing them duplicates the live tree or
//!   ingests the private metadata dir as garbage folders);
//! * a source with no Markdown files yields `NoMarkdownFiles` instead of a
//!   "completed" result with zero nodes;
//! * an ordinary external Markdown folder still imports normally.

use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};

use rusqlite::Connection;
use tempfile::tempdir;

use znotes_core::db::open_db;
use znotes_core::import::{
    import_files_into, import_tree, import_tree_into, import_tree_with_cancel,
    validate_import_source, ImportError,
};

/// A freshly migrated in-memory database (no discoverable vault).
fn mem_db() -> Connection {
    open_db(":memory:").expect("open in-memory db")
}

/// A file-backed vault: a temp dir whose `.znotes/index.db` is open, so
/// `vault_root_for_connection` resolves the vault root and the guards apply.
fn file_vault() -> (tempfile::TempDir, Connection) {
    let dir = tempdir().unwrap();
    let db_path = dir.path().join(".znotes").join("index.db");
    let conn = open_db(&db_path).unwrap();
    (dir, conn)
}

fn write_md(dir: &Path, name: &str, body: &str) {
    std::fs::write(dir.join(name), body).unwrap();
}

#[test]
fn import_rejects_vault_root_as_source() {
    let (vault, conn) = file_vault();
    let result = validate_import_source(&conn, vault.path());
    assert!(
        matches!(result, Err(ImportError::SourceInsideVault(_))),
        "the vault root is not a valid import source: {result:?}"
    );
}

#[test]
fn import_rejects_notes_dir_as_source() {
    let (vault, conn) = file_vault();
    let notes = vault.path().join("notes");
    std::fs::create_dir_all(&notes).unwrap();
    write_md(&notes, "0000-note.md", "---\ntitle: note\n---\nbody\n");

    let result = validate_import_source(&conn, &notes);
    assert!(
        matches!(result, Err(ImportError::SourceInsideVault(_))),
        "notes/ is not a valid import source: {result:?}"
    );
}

#[test]
fn import_rejects_znotes_dir_as_source() {
    let (vault, conn) = file_vault();
    let meta = vault.path().join(".znotes");

    let result = validate_import_source(&conn, &meta);
    assert!(
        matches!(result, Err(ImportError::SourceInsideVault(_))),
        ".znotes/ is not a valid import source: {result:?}"
    );
}

#[test]
fn import_rejects_export_dir_as_source() {
    let (vault, conn) = file_vault();
    let export = vault.path().join("export");
    std::fs::create_dir_all(&export).unwrap();
    write_md(&export, "0000-note.md", "---\ntitle: note\n---\nbody\n");

    let result = validate_import_source(&conn, &export);
    assert!(
        matches!(result, Err(ImportError::SourceInsideVault(_))),
        "the default export/ dir is not a valid import source: {result:?}"
    );
}

#[test]
fn import_rejects_source_without_markdown() {
    // A real, readable directory that simply has no `.md` files anywhere.
    let source = tempdir().unwrap();
    std::fs::create_dir_all(source.path().join("sub")).unwrap();
    std::fs::write(source.path().join("readme.txt"), "not markdown").unwrap();

    let mut conn = mem_db();
    let result = import_tree(&mut conn, source.path(), |_, _| {});
    assert!(
        matches!(result, Err(ImportError::NoMarkdownFiles)),
        "an empty Markdown source must be reported, not silently completed: {result:?}"
    );
}

#[test]
fn import_accepts_external_markdown_dir() {
    let source = tempdir().unwrap();
    write_md(source.path(), "0000-a.md", "---\ntitle: A\n---\nfirst\n");
    let sub = source.path().join("0001-b");
    std::fs::create_dir_all(&sub).unwrap();
    write_md(&sub, "_index.md", "---\ntitle: B\ntype: folder\n---\n");
    write_md(&sub, "0000-c.md", "---\ntitle: C\n---\nthird\n");

    let mut conn = mem_db();
    let stats = import_tree(&mut conn, source.path(), |_, _| {}).unwrap();
    // A + folder B (sidecar) + C.
    assert_eq!(stats.nodes, 3);
    assert_eq!(stats.files, 3);
}

#[test]
fn import_observes_cancel_flag_and_stops_early() {
    // Mirrors the command wiring: the walk polls an `AtomicBool` on every
    // progress tick, so setting it mid-transfer returns `Cancelled` promptly
    // instead of finishing the whole source.
    let source = tempdir().unwrap();
    for index in 0..5 {
        write_md(
            source.path(),
            &format!("000{index}-n.md"),
            "---\ntitle: n\n---\nx\n",
        );
    }

    let cancel = AtomicBool::new(false);
    let seen = std::cell::Cell::new(0usize);
    let mut conn = mem_db();
    let result = import_tree_with_cancel(&mut conn, source.path(), |_, _| {
        let seen_now = seen.get() + 1;
        seen.set(seen_now);
        if seen_now == 2 {
            cancel.store(true, Ordering::SeqCst);
        }
        !cancel.load(Ordering::SeqCst)
    });

    assert!(matches!(result, Err(ImportError::Cancelled)));
    assert_eq!(seen.get(), 2, "stops as soon as the flag is observed");
}

/* -------------------------------------------------------------------------- */
/* Import into a chosen folder (single / multiple files, folders, Docmost)   */
/* -------------------------------------------------------------------------- */

/// Create a folder node and return its id.
fn make_folder(conn: &Connection, parent: Option<i64>, title: &str) -> i64 {
    conn.execute(
        "INSERT INTO nodes (uid, parent_id, type, title, sort) VALUES (?1, ?2, 'folder', ?3, 0)",
        rusqlite::params![znotes_core::db::new_uid(), parent, title],
    )
    .unwrap();
    conn.last_insert_rowid()
}

fn node_parent(conn: &Connection, id: i64) -> Option<i64> {
    conn.query_row("SELECT parent_id FROM nodes WHERE id = ?1", [id], |row| row.get(0))
        .unwrap()
}

#[test]
fn import_single_markdown_file_into_folder() {
    let source = tempdir().unwrap();
    write_md(source.path(), "0000-plan.md", "---\ntitle: 计划\n---\n第一步\n");
    let mut conn = mem_db();
    let folder = make_folder(&conn, None, "工作");

    let outcome = import_files_into(
        &mut conn,
        &[source.path().join("0000-plan.md")],
        Some(folder),
        |_, _| true,
    )
    .unwrap();
    assert_eq!(outcome.stats.nodes, 1);
    assert_eq!(outcome.stats.files, 1);
    assert_eq!(outcome.node_ids.len(), 1);
    let id = outcome.node_ids[0];
    assert_eq!(node_parent(&conn, id), Some(folder));
    let (title, node_type): (String, String) = conn
        .query_row("SELECT title, type FROM nodes WHERE id = ?1", [id], |row| {
            Ok((row.get(0)?, row.get(1)?))
        })
        .unwrap();
    assert_eq!(title, "计划");
    assert_eq!(node_type, "page");
}

#[test]
fn import_several_files_ignores_non_markdown_and_keeps_order() {
    let source = tempdir().unwrap();
    write_md(source.path(), "0000-a.md", "---\ntitle: A\n---\na\n");
    write_md(source.path(), "0001-b.md", "无 frontmatter 的笔记\n");
    std::fs::write(source.path().join("pic.png"), b"png").unwrap();
    std::fs::write(source.path().join("readme.txt"), "text").unwrap();
    let mut conn = mem_db();
    let folder = make_folder(&conn, None, "资料");

    let files = vec![
        source.path().join("0000-a.md"),
        source.path().join("pic.png"),
        source.path().join("readme.txt"),
        source.path().join("0001-b.md"),
    ];
    let outcome = import_files_into(&mut conn, &files, Some(folder), |_, _| true).unwrap();
    assert_eq!(outcome.stats.files, 2, "only Markdown files are imported");
    assert_eq!(outcome.node_ids.len(), 2);
    let titles: Vec<String> = outcome
        .node_ids
        .iter()
        .map(|id| {
            conn.query_row("SELECT title FROM nodes WHERE id = ?1", [id], |row| row.get(0))
                .unwrap()
        })
        .collect();
    // The second file has no frontmatter: its file name (minus the sort prefix) is the title.
    assert_eq!(titles, vec!["A".to_string(), "b".to_string()]);
    for id in &outcome.node_ids {
        assert_eq!(node_parent(&conn, *id), Some(folder));
    }
}

#[test]
fn import_files_rejects_only_non_markdown_files() {
    let source = tempdir().unwrap();
    std::fs::write(source.path().join("pic.png"), b"png").unwrap();
    let mut conn = mem_db();
    let folder = make_folder(&conn, None, "资料");
    let result = import_files_into(
        &mut conn,
        &[source.path().join("pic.png")],
        Some(folder),
        |_, _| true,
    );
    assert!(matches!(result, Err(ImportError::NoMarkdownFiles)));
}

#[test]
fn import_single_file_resolves_sibling_attachments() {
    let source = tempdir().unwrap();
    std::fs::create_dir_all(source.path().join("assets")).unwrap();
    std::fs::write(source.path().join("assets/pic.png"), b"img-bytes").unwrap();
    write_md(
        source.path(),
        "note.md",
        "---\ntitle: 带图笔记\n---\n![图](assets/pic.png)\n",
    );
    let mut conn = mem_db();
    let folder = make_folder(&conn, None, "资料");
    let outcome = import_files_into(
        &mut conn,
        &[source.path().join("note.md")],
        Some(folder),
        |_, _| true,
    )
    .unwrap();
    assert_eq!(outcome.stats.assets, 1, "the sibling image is registered");
    let id = outcome.node_ids[0];
    let body: String = conn
        .query_row("SELECT content FROM blocks WHERE node_id = ?1", [id], |row| {
            row.get(0)
        })
        .unwrap();
    assert!(body.contains("assets/pic.png"));
}

#[test]
fn import_tree_into_lands_children_in_the_chosen_folder() {
    let source = tempdir().unwrap();
    write_md(source.path(), "0000-a.md", "---\ntitle: A\n---\na\n");
    let sub = source.path().join("0001-b");
    std::fs::create_dir_all(&sub).unwrap();
    write_md(&sub, "_index.md", "---\ntitle: B\ntype: folder\n---\n");
    write_md(&sub, "0000-c.md", "---\ntitle: C\n---\nc\n");
    let mut conn = mem_db();
    let target = make_folder(&conn, None, "目标");

    let outcome = import_tree_into(&mut conn, source.path(), Some(target), |_, _| true).unwrap();
    assert_eq!(outcome.stats.nodes, 3, "A + folder B + C");
    assert_eq!(outcome.node_ids.len(), 2, "two top-level rows under the target");
    for id in &outcome.node_ids {
        assert_eq!(node_parent(&conn, *id), Some(target));
    }
    // The source directory itself is not turned into a node.
    let targets: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM nodes WHERE parent_id = ?1",
            [target],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(targets, 2);
}

#[test]
fn import_into_rejects_missing_or_non_folder_parent() {
    let source = tempdir().unwrap();
    write_md(source.path(), "a.md", "---\ntitle: A\n---\na\n");
    let mut conn = mem_db();
    let result = import_files_into(
        &mut conn,
        &[source.path().join("a.md")],
        Some(4242),
        |_, _| true,
    );
    assert!(
        matches!(result, Err(ImportError::ParentNotFound(4242))),
        "a missing destination folder must be reported: {result:?}"
    );
}

#[test]
fn import_docmost_into_a_folder_creates_children_under_it() {
    let source = tempdir().unwrap();
    write_md(source.path(), "docmost-metadata.json", "{\"pages\": {}}");
    // A minimal manifest with one top-level page file.
    let manifest = r#"{
        "exportedAt": "2026-12-09T14:25:36.640Z",
        "source": "docmost",
        "version": "0.97.0",
        "pages": {
            "页面.md": {
                "pageId": "p1", "slugId": "s1", "icon": null, "position": "a",
                "parentPath": null, "createdAt": "2025-01-02T03:04:05.000Z",
                "updatedAt": "2025-01-02T03:04:05.000Z"
            }
        }
    }"#;
    write_md(source.path(), "docmost-metadata.json", manifest);
    write_md(source.path(), "页面.md", "# 页面\n\n正文。\n");
    let mut conn = mem_db();
    let target = make_folder(&conn, None, "目标");

    let outcome = znotes_core::docmost::import_docmost_into_with_cancel(
        &mut conn,
        None,
        source.path(),
        Some(target),
        |_, _| true,
    )
    .unwrap();
    assert_eq!(outcome.stats.nodes, 1);
    assert_eq!(outcome.node_ids.len(), 1);
    assert_eq!(node_parent(&conn, outcome.node_ids[0]), Some(target));
}
