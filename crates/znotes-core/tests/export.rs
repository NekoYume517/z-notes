//! Integration tests for whole-tree Markdown export and import (N34).
//!
//! Each test builds a small tree in an in-memory database, exports it to a
//! temporary directory, then (where relevant) re-imports it into a fresh
//! in-memory database to assert the round-trip contract:
//!
//! * the directory layout mirrors the tree;
//! * each note `.md` carries the right frontmatter and body;
//! * node tree, titles, attributes and body text survive export → import;
//! * attachments are copied into `assets/` and re-registered on import;
//! * progress is reported and cancellation works.

use std::cell::RefCell;
use std::collections::{BTreeMap, HashMap};
use std::path::Path;

use rusqlite::{params, Connection};
use tempfile::tempdir;

use znotes_core::db::{self, open_db};
use znotes_core::export::{
    export_node_with_cancel, export_note_file_with_cancel, export_tree, export_tree_with_cancel,
    validate_export_destination, ExportError, ExportMode,
};
use znotes_core::import::import_tree;

/* -------------------------------------------------------------------------- */
/* Fixtures                                                                    */
/* -------------------------------------------------------------------------- */

/// A freshly migrated in-memory database.
fn mem_db() -> Connection {
    open_db(":memory:").expect("open in-memory db")
}

/// Ids of the sample tree, plus the content expected after a round-trip.
#[allow(dead_code)]
struct Sample {
    folder: i64,
    arch: i64,
    weekly: i64,
    welcome: i64,
    weekly_uid: String,
}

fn insert_node(
    conn: &Connection,
    parent: Option<i64>,
    node_type: &str,
    title: &str,
    sort: i64,
) -> i64 {
    conn.execute(
        "INSERT INTO nodes (uid, parent_id, type, title, sort) VALUES (?1, ?2, ?3, ?4, ?5)",
        params![db::new_uid(), parent, node_type, title, sort],
    )
    .unwrap();
    conn.last_insert_rowid()
}

fn insert_block(conn: &Connection, node_id: i64, sort: i64, content: &str) {
    conn.execute(
        "INSERT INTO blocks (uid, node_id, parent_block_id, type, sort, content, props) \
         VALUES (?1, ?2, NULL, 'paragraph', ?3, ?4, '{}')",
        params![db::new_uid(), node_id, sort, content],
    )
    .unwrap();
}

fn set_attr(conn: &Connection, node_id: i64, name: &str, value: &str) {
    let existing: Option<i64> = conn
        .query_row("SELECT id FROM attributes WHERE name = ?1", [name], |row| {
            row.get(0)
        })
        .ok();
    let attribute_id = match existing {
        Some(id) => id,
        None => {
            conn.execute(
                "INSERT INTO attributes (uid, name, type, options) VALUES (?1, ?2, 'text', '[]')",
                params![db::new_uid(), name],
            )
            .unwrap();
            conn.last_insert_rowid()
        }
    };
    conn.execute(
        "INSERT INTO node_attr_values (node_id, attribute_id, value) VALUES (?1, ?2, ?3) \
         ON CONFLICT(node_id, attribute_id) DO UPDATE SET value = excluded.value",
        params![node_id, attribute_id, value],
    )
    .unwrap();
}

fn weekly_uid_of(conn: &Connection, weekly: i64) -> String {
    conn.query_row("SELECT uid FROM nodes WHERE id = ?1", [weekly], |row| {
        row.get(0)
    })
    .unwrap()
}

/// Build the sample tree:
///
/// ```text
/// 项目/ (folder, sort 0)
///   架构.md (note, sort 0, one block)
///   周报.md (note, sort 1, two blocks, image, status + tags attrs, attachment)
/// 欢迎.md (note, sort 1, one block)
/// ```
fn build_sample(conn: &Connection, asset_source: &Path, asset_size: i64) -> Sample {
    let folder = insert_node(conn, None, "folder", "项目", 0);

    let arch = insert_node(conn, Some(folder), "note", "架构", 0);
    insert_block(conn, arch, 0, "架构说明：三层结构。");

    let weekly = insert_node(conn, Some(folder), "note", "周报", 1);
    insert_block(conn, weekly, 0, "第一周进展。");
    insert_block(conn, weekly, 1, "![架构图](assets/pic.png)");
    set_attr(conn, weekly, "status", "doing");
    set_attr(conn, weekly, "tags", "work, weekly");

    // Register the attachment with an absolute source path so export can read
    // its bytes regardless of the working directory.
    conn.execute(
        "INSERT INTO attachments (uid, node_id, hash, mime, size, path) \
         VALUES (?1, ?2, 'fnv1a:test', 'image/png', ?3, ?4)",
        params![
            db::new_uid(),
            weekly,
            asset_size,
            asset_source.to_string_lossy()
        ],
    )
    .unwrap();

    let welcome = insert_node(conn, None, "note", "欢迎", 1);
    insert_block(conn, welcome, 0, "# 欢迎\n\n这是首页。");

    let weekly_uid = weekly_uid_of(conn, weekly);
    Sample {
        folder,
        arch,
        weekly,
        welcome,
        weekly_uid,
    }
}

/// Create a PNG-ish source file inside `dir` and return its absolute path.
fn make_asset(dir: &Path) -> (std::path::PathBuf, i64) {
    let path = dir.join("pic.png");
    let bytes = b"\x89PNG\r\n\x1a\n fake image bytes";
    std::fs::write(&path, bytes).unwrap();
    (path, bytes.len() as i64)
}

/* -------------------------------------------------------------------------- */
/* Database snapshot helpers                                                   */
/* -------------------------------------------------------------------------- */

struct Row {
    id: i64,
    parent: Option<i64>,
    node_type: String,
    title: String,
    sort: i64,
}

fn load_rows(conn: &Connection) -> Vec<Row> {
    let mut stmt = conn
        .prepare("SELECT id, parent_id, type, title, sort FROM nodes WHERE deleted = 0")
        .unwrap();
    stmt.query_map([], |row| {
        Ok(Row {
            id: row.get(0)?,
            parent: row.get(1)?,
            node_type: row.get(2)?,
            title: row.get(3)?,
            sort: row.get(4)?,
        })
    })
    .unwrap()
    .collect::<rusqlite::Result<Vec<_>>>()
    .unwrap()
}

fn build_index(rows: &[Row]) -> HashMap<i64, usize> {
    rows.iter().enumerate().map(|(i, row)| (row.id, i)).collect()
}

/// Full title path (e.g. `项目/周报`) for every node, keyed to `(type, sort)`.
fn structure(conn: &Connection) -> BTreeMap<String, (String, i64)> {
    let rows = load_rows(conn);
    let index = build_index(&rows);
    let mut out = BTreeMap::new();
    for row in &rows {
        let mut titles = Vec::new();
        let mut current = Some(row.id);
        while let Some(id) = current {
            let node = &rows[*index.get(&id).unwrap()];
            titles.push(node.title.clone());
            current = node.parent;
        }
        titles.reverse();
        out.insert(titles.join("/"), (row.node_type.clone(), row.sort));
    }
    out
}

/// Title path -> node id, for locating matching nodes across databases.
fn path_ids(conn: &Connection) -> BTreeMap<String, i64> {
    let rows = load_rows(conn);
    let index = build_index(&rows);
    let mut out = BTreeMap::new();
    for row in &rows {
        let mut titles = Vec::new();
        let mut current = Some(row.id);
        while let Some(id) = current {
            let node = &rows[*index.get(&id).unwrap()];
            titles.push(node.title.clone());
            current = node.parent;
        }
        titles.reverse();
        out.insert(titles.join("/"), row.id);
    }
    out
}

/// The note body: block contents in document order, blank-line joined.
fn body_of(conn: &Connection, node_id: i64) -> String {
    let mut stmt = conn
        .prepare("SELECT content FROM blocks WHERE node_id = ?1 ORDER BY parent_block_id, sort, id")
        .unwrap();
    let parts: Vec<String> = stmt
        .query_map([node_id], |row| row.get::<_, String>(0))
        .unwrap()
        .collect::<rusqlite::Result<Vec<_>>>()
        .unwrap()
        .into_iter()
        .map(|content| content.trim_end_matches('\n').to_string())
        .filter(|content| !content.trim().is_empty())
        .collect();
    parts.join("\n\n")
}

/// Attribute values of a node as `name -> value`.
fn attrs_of(conn: &Connection, node_id: i64) -> BTreeMap<String, String> {
    let mut stmt = conn
        .prepare(
            "SELECT a.name, v.value FROM node_attr_values v \
             JOIN attributes a ON a.id = v.attribute_id \
             WHERE v.node_id = ?1 ORDER BY a.name",
        )
        .unwrap();
    stmt.query_map([node_id], |row| {
        Ok((row.get::<_, String>(0)?, row.get::<_, Option<String>>(1)?))
    })
    .unwrap()
    .collect::<rusqlite::Result<Vec<_>>>()
    .unwrap()
    .into_iter()
    .filter_map(|(name, value)| value.map(|value| (name, value)))
    .collect()
}

fn node_id_by_title(conn: &Connection, title: &str) -> i64 {
    conn.query_row(
        "SELECT id FROM nodes WHERE title = ?1 AND deleted = 0 LIMIT 1",
        [title],
        |row| row.get(0),
    )
    .unwrap()
}

/* -------------------------------------------------------------------------- */
/* Tests                                                                       */
/* -------------------------------------------------------------------------- */

#[test]
fn export_mirrors_tree_and_assets() {
    let conn = mem_db();
    let work = tempdir().unwrap();
    let (asset, size) = make_asset(work.path());
    build_sample(&conn, &asset, size);

    let dest = work.path().join("out");
    let stats = export_tree(&conn, &dest, |_, _| {}).unwrap();

    // The folder always carries an `_index.md` so its real title survives;
    // the notes are plain files.
    let folder_dir = dest.join("0000-项目");
    assert!(folder_dir.is_dir(), "folder becomes a directory");
    assert!(folder_dir.join("_index.md").is_file(), "folder sidecar");
    assert!(folder_dir.join("0000-架构.md").is_file());
    assert!(folder_dir.join("0001-周报.md").is_file());
    assert!(dest.join("0001-欢迎.md").is_file());

    // The attachment is copied next to its note into assets/.
    assert!(folder_dir.join("assets").join("pic.png").is_file());

    assert_eq!(stats.nodes, 4, "folder + three notes");
    assert_eq!(stats.files, 4, "three notes + the folder sidecar");
    assert_eq!(stats.notes, 3, "three non-folder notes");
    assert_eq!(stats.folders, 1, "one folder");
    assert_eq!(stats.assets, 1, "one attachment copied");
    assert_eq!(stats.skipped, 0);
}

#[test]
fn export_writes_frontmatter_and_body() {
    let conn = mem_db();
    let work = tempdir().unwrap();
    let (asset, size) = make_asset(work.path());
    let sample = build_sample(&conn, &asset, size);

    let dest = work.path().join("out");
    export_tree(&conn, &dest, |_, _| {}).unwrap();

    let text = std::fs::read_to_string(dest.join("0000-项目").join("0001-周报.md")).unwrap();
    assert!(text.starts_with("---\n"), "frontmatter block first: {text}");
    assert!(text.contains("title: 周报"));
    assert!(text.contains("type: note"));
    assert!(text.contains(&format!("uid: {}", sample.weekly_uid)));
    assert!(text.contains("sort: 1"));
    assert!(text.contains("status: doing"));
    assert!(text.contains("tags: work, weekly"));
    // Body: both blocks, blank-line separated, image reference intact.
    assert!(text.contains("第一周进展。"));
    assert!(text.contains("![架构图](assets/pic.png)"));
    // Attributes are sorted, so status precedes tags.
    let status_at = text.find("status: doing").unwrap();
    let tags_at = text.find("tags: work, weekly").unwrap();
    assert!(status_at < tags_at);
}

#[test]
fn export_reports_progress_and_stats() {
    let conn = mem_db();
    let work = tempdir().unwrap();
    let (asset, size) = make_asset(work.path());
    build_sample(&conn, &asset, size);

    let dest = work.path().join("out");
    let events = RefCell::new(Vec::<(usize, usize)>::new());
    let stats = export_tree(&conn, &dest, |processed, total| {
        events.borrow_mut().push((processed, total));
    })
    .unwrap();

    let events = events.into_inner();
    assert_eq!(events.len(), 4, "one progress tick per node");
    // Every event reports the same total; processed climbs 1..=4.
    assert!(events.iter().all(|(_, total)| *total == 4));
    let processed: Vec<usize> = events.iter().map(|(processed, _)| *processed).collect();
    assert_eq!(processed, vec![1, 2, 3, 4]);
    assert_eq!(stats.nodes, 4);
}

#[test]
fn import_rebuilds_node_tree() {
    let conn = mem_db();
    let work = tempdir().unwrap();
    let (asset, size) = make_asset(work.path());
    build_sample(&conn, &asset, size);

    let dest = work.path().join("out");
    export_tree(&conn, &dest, |_, _| {}).unwrap();

    let mut imported = mem_db();
    let stats = import_tree(&mut imported, &dest, |_, _| {}).unwrap();
    assert_eq!(stats.nodes, 4);
    // Three notes + the folder sidecar, which restores the folder's title.
    assert_eq!(stats.files, 4);
    assert_eq!(
        stats.blocks, 3,
        "one block per note (two blocks joined on export)"
    );

    // Full path -> (type, sort). The folder's type and title come back from
    // its `_index.md` sidecar rather than from the slugged directory name.
    let expected: BTreeMap<String, (String, i64)> = [
        ("项目".to_string(), ("folder".to_string(), 0)),
        ("项目/架构".to_string(), ("note".to_string(), 0)),
        ("项目/周报".to_string(), ("note".to_string(), 1)),
        ("欢迎".to_string(), ("note".to_string(), 1)),
    ]
    .into_iter()
    .collect();
    assert_eq!(structure(&imported), expected);
}

#[test]
fn roundtrip_preserves_bodies_and_attributes() {
    let conn = mem_db();
    let work = tempdir().unwrap();
    let (asset, size) = make_asset(work.path());
    build_sample(&conn, &asset, size);

    let dest = work.path().join("out");
    export_tree(&conn, &dest, |_, _| {}).unwrap();

    let mut imported = mem_db();
    import_tree(&mut imported, &dest, |_, _| {}).unwrap();

    let orig_ids = path_ids(&conn);
    let new_ids = path_ids(&imported);
    assert_eq!(
        orig_ids.keys().collect::<Vec<_>>(),
        new_ids.keys().collect::<Vec<_>>(),
        "same set of node paths"
    );

    for (path, orig_id) in &orig_ids {
        let new_id = new_ids[path];
        assert_eq!(
            body_of(&conn, *orig_id),
            body_of(&imported, new_id),
            "body mismatch at {path}"
        );
        assert_eq!(
            attrs_of(&conn, *orig_id),
            attrs_of(&imported, new_id),
            "attributes mismatch at {path}"
        );
    }

    // Spot-check the weekly note explicitly.
    let new_weekly = node_id_by_title(&imported, "周报");
    let attrs = attrs_of(&imported, new_weekly);
    assert_eq!(attrs.get("status").map(String::as_str), Some("doing"));
    assert_eq!(attrs.get("tags").map(String::as_str), Some("work, weekly"));
}

#[test]
fn roundtrip_registers_attachments() {
    let conn = mem_db();
    let work = tempdir().unwrap();
    let (asset, size) = make_asset(work.path());
    build_sample(&conn, &asset, size);

    let dest = work.path().join("out");
    export_tree(&conn, &dest, |_, _| {}).unwrap();

    let mut imported = mem_db();
    import_tree(&mut imported, &dest, |_, _| {}).unwrap();

    let weekly = node_id_by_title(&imported, "周报");
    let (path, mime, size): (String, Option<String>, i64) = imported
        .query_row(
            "SELECT path, mime, size FROM attachments WHERE node_id = ?1",
            [weekly],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .unwrap();
    assert_eq!(path, "assets/pic.png");
    assert_eq!(mime.as_deref(), Some("image/png"));
    assert!(size > 0);
}

#[test]
fn export_skips_missing_attachments() {
    let conn = mem_db();
    let work = tempdir().unwrap();
    let (asset, size) = make_asset(work.path());
    let sample = build_sample(&conn, &asset, size);

    // A dangling attachment (source file never existed) must be skipped, not
    // fatal.
    conn.execute(
        "INSERT INTO attachments (uid, node_id, hash, mime, size, path) \
         VALUES (?1, ?2, 'fnv1a:x', 'image/png', 10, 'does/not/exist.png')",
        params![db::new_uid(), sample.welcome],
    )
    .unwrap();

    let dest = work.path().join("out");
    let stats = export_tree(&conn, &dest, |_, _| {}).unwrap();
    assert_eq!(stats.assets, 1, "only the real attachment is copied");
    assert_eq!(stats.skipped, 1, "the missing one is counted as skipped");
}

#[test]
fn export_can_be_cancelled() {
    let conn = mem_db();
    let work = tempdir().unwrap();
    let (asset, size) = make_asset(work.path());
    build_sample(&conn, &asset, size);

    let dest = work.path().join("out");
    let result = export_tree_with_cancel(&conn, &dest, |_, _| false);
    assert!(matches!(result, Err(ExportError::Cancelled)));
}

#[test]
fn empty_folder_title_and_spaced_link_survive_export_import() {
    // N48 rework, end to end: the folder name on disk is a slug
    // (`0000-my-project-1`), so the title can only come back from the
    // `_index.md` frontmatter; and a note body whose link destinations
    // contain spaces or parentheses must come back byte-for-byte.
    let conn = mem_db();
    let folder = insert_node(&conn, None, "folder", "My Project (1)", 0);
    // No body, no attributes: the empty folder is the case that used to lose
    // its title.
    let note = insert_node(&conn, Some(folder), "note", "Notes", 0);
    let body = "见 [季度 报告](<assets/季度 报告.pdf>) 与 [x](<my file.md>)。";
    insert_block(&conn, note, 0, body);

    let work = tempdir().unwrap();
    let dest = work.path().join("out");
    export_tree(&conn, &dest, |_, _| {}).unwrap();

    // The empty folder still gets its sidecar, and the directory name is the
    // slug rather than the title.
    let folder_dir = dest.join("0000-my-project-1");
    assert!(folder_dir.is_dir(), "folder dir is the slug");
    let index = std::fs::read_to_string(folder_dir.join("_index.md")).unwrap();
    assert!(index.contains("title: My Project (1)"), "{index}");
    assert!(index.contains("type: folder"), "{index}");
    // The link destinations are written verbatim, angle brackets included.
    let note_file = std::fs::read_to_string(folder_dir.join("0000-notes.md")).unwrap();
    assert!(note_file.contains(body), "{note_file}");

    let mut imported = mem_db();
    import_tree(&mut imported, &dest, |_, _| {}).unwrap();

    // The folder title is the original, not the slug.
    let folder_title: String = imported
        .query_row(
            "SELECT title FROM nodes WHERE type = 'folder' AND deleted = 0",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(folder_title, "My Project (1)");

    // The note's body is byte-identical, so every link (and its destination)
    // came through unchanged.
    let imported_note = node_id_by_title(&imported, "Notes");
    assert_eq!(body_of(&imported, imported_note), body);
}

/* -------------------------------------------------------------------------- */
/* Path guard (N82 rework)                                                     */
/* -------------------------------------------------------------------------- */

/// A file-backed vault: a temp dir whose `.znotes/index.db` is open, so
/// `vault_root_for_connection` resolves the vault root and the guards apply.
fn file_vault() -> (tempfile::TempDir, Connection) {
    let dir = tempdir().unwrap();
    let db_path = dir.path().join(".znotes").join("index.db");
    let conn = open_db(&db_path).unwrap();
    (dir, conn)
}

#[test]
fn export_rejects_destination_inside_notes_dir() {
    let (vault, conn) = file_vault();
    insert_node(&conn, None, "note", "note", 0);

    let dest = vault.path().join("notes").join("out");
    let err = validate_export_destination(&conn, &dest).unwrap_err();
    assert!(
        matches!(err, ExportError::DestinationInsideVault(_)),
        "destination under notes/ must be rejected: {err:?}"
    );
    assert!(!dest.exists(), "the rejected destination is never created");
}

#[test]
fn export_rejects_destination_inside_znotes_dir() {
    let (vault, conn) = file_vault();
    insert_node(&conn, None, "note", "note", 0);

    let dest = vault.path().join(".znotes").join("out");
    let err = validate_export_destination(&conn, &dest).unwrap_err();
    assert!(
        matches!(err, ExportError::DestinationInsideVault(_)),
        "destination under .znotes/ must be rejected: {err:?}"
    );
}

#[test]
fn export_allows_destination_outside_vault() {
    let (vault, conn) = file_vault();
    insert_node(&conn, None, "note", "note", 0);

    let outside = tempdir().unwrap();
    let dest = outside.path().join("out");
    validate_export_destination(&conn, &dest).expect("outside destination is allowed");
    let stats = export_tree(&conn, &dest, |_, _| {}).unwrap();
    assert_eq!(stats.nodes, 1);
    assert_eq!(stats.notes, 1, "a leaf note is counted as a note, not a folder");
    assert_eq!(stats.folders, 0);
    assert!(dest.join("0000-note.md").is_file());
    // The vault itself was not touched.
    assert!(vault.path().join(".znotes").is_dir());
}


/* -------------------------------------------------------------------------- */
/* Single-node / subtree export                                                */
/* -------------------------------------------------------------------------- */

#[test]
fn export_folder_into_a_fresh_subfolder() {
    let assets = tempdir().unwrap();
    let (asset, size) = make_asset(assets.path());
    let conn = mem_db();
    let sample = build_sample(&conn, &asset, size);
    let dest = tempdir().unwrap();

    let (stats, out_dir) = export_node_with_cancel(
        &conn,
        sample.folder,
        dest.path(),
        ExportMode::Subfolder,
        |_, _| true,
    )
    .unwrap();
    assert_eq!(out_dir, dest.path().join("项目导出"));
    // The chosen folder subtree: 项目, 架构, 周报 — not the unrelated 欢迎 note.
    assert_eq!(stats.nodes, 3);
    assert_eq!(stats.folders, 1);
    assert_eq!(stats.notes, 2);
    assert_eq!(stats.files, 3);
    assert_eq!(stats.assets, 1);
    assert!(out_dir.join("0000-项目").join("_index.md").is_file());
    assert!(out_dir.join("0000-项目").join("0000-架构.md").is_file());
    assert!(out_dir.join("0000-项目").join("assets").join("pic.png").is_file());
    assert!(!out_dir.join("0000-项目").join("0001-欢迎.md").exists());
}

#[test]
fn export_same_folder_twice_never_overwrites() {
    let conn = mem_db();
    let folder = insert_node(&conn, None, "folder", "项目", 0);
    let dest = tempdir().unwrap();

    let (_, first) = export_node_with_cancel(&conn, folder, dest.path(), ExportMode::Subfolder, |_, _| true).unwrap();
    let (_, second) = export_node_with_cancel(&conn, folder, dest.path(), ExportMode::Subfolder, |_, _| true).unwrap();
    assert_eq!(first, dest.path().join("项目导出"));
    assert_eq!(second, dest.path().join("项目导出 (2)"));
    assert!(first.is_dir() && second.is_dir());
}

#[test]
fn export_single_note_to_an_exact_file_and_assets() {
    let assets = tempdir().unwrap();
    let (asset, size) = make_asset(assets.path());
    let conn = mem_db();
    let sample = build_sample(&conn, &asset, size);
    let dest = tempdir().unwrap();
    let target = dest.path().join("周报导出.md");

    let stats = export_note_file_with_cancel(&conn, sample.weekly, &target, |_, _| true).unwrap();
    assert_eq!(stats.nodes, 1);
    assert_eq!(stats.notes, 1);
    assert_eq!(stats.files, 1);
    assert_eq!(stats.assets, 1);
    let text = std::fs::read_to_string(&target).unwrap();
    assert!(text.contains("title: 周报"));
    assert!(target.parent().unwrap().join("assets").join("pic.png").is_file());
    // Only that one note is exported.
    assert!(!dest.path().join("架构导出.md").exists());
}

#[test]
fn export_node_rejects_a_missing_or_deleted_node() {
    let conn = mem_db();
    let dest = tempdir().unwrap();
    let err = export_node_with_cancel(&conn, 999, dest.path(), ExportMode::Subfolder, |_, _| true).unwrap_err();
    assert!(matches!(err, ExportError::NodeNotFound(999)), "{err:?}");
}

#[test]
fn export_node_direct_mode_writes_into_the_destination() {
    let conn = mem_db();
    let note = insert_node(&conn, None, "note", "欢迎", 1);
    insert_block(&conn, note, 0, "正文");
    let dest = tempdir().unwrap();
    let (stats, out_dir) = export_node_with_cancel(&conn, note, dest.path(), ExportMode::Direct, |_, _| true).unwrap();
    assert_eq!(out_dir, dest.path());
    assert_eq!(stats.nodes, 1);
    assert!(dest.path().join("0001-欢迎.md").is_file());
}
