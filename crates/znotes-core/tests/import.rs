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
    import_tree, import_tree_with_cancel, validate_import_source, ImportError,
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
