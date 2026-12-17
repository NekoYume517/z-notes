//! Integration tests for importing a Docmost space export (N97).
//!
//! The fixtures mirror the real export layout: a `docmost-metadata.json`
//! manifest, one `.md` per page, a same-named directory for pages that have
//! children, and attachments under `<page dir>/files/<uuid>/<name>`.

use std::fs;
use std::io::Write;
use std::path::Path;

use rusqlite::Connection;
use serde_json::json;
use tempfile::tempdir;

use znotes_core::attachments::vault_root_for_connection;
use znotes_core::db::open_db;
use znotes_core::docmost::{import_docmost, is_docmost_export};

fn file_vault() -> (tempfile::TempDir, Connection) {
    let dir = tempdir().unwrap();
    let db_path = dir.path().join(".znotes").join("index.db");
    let conn = open_db(&db_path).unwrap();
    (dir, conn)
}

fn write_file(root: &Path, relative: &str, bytes: &[u8]) {
    let path = root.join(relative);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).unwrap();
    }
    fs::write(path, bytes).unwrap();
}

fn page(position: &str, parent: Option<&str>, updated: &str) -> serde_json::Value {
    json!({
        "pageId": "00000000-0000-0000-0000-000000000000",
        "slugId": "slug",
        "icon": null,
        "position": position,
        "parentPath": parent,
        "createdAt": "2025-01-02T03:04:05.000Z",
        "updatedAt": updated
    })
}

fn write_export(root: &Path) {
    let manifest = json!({
        "exportedAt": "2026-12-09T14:25:36.640Z",
        "source": "docmost",
        "version": "0.97.0",
        "pages": {
            "2026年.md": page("a", None, "2026-03-02T16:44:51.473Z"),
            "2026年/3月.md": page("a1", Some("2026年.md"), "2026-03-02T16:45:16.939Z"),
            "2026年/3月/3月4日.md": page("a2", Some("2026年/3月.md"), "2026-03-02T17:00:00.000Z"),
            "华为笔记.md": page("b", None, "2025-07-01T00:00:00.000Z"),
            "华为笔记/2022.7.21.md": page("b1", Some("华为笔记.md"), "2025-07-02T00:00:00.000Z")
        }
    });
    write_file(
        root,
        "docmost-metadata.json",
        manifest.to_string().as_bytes(),
    );

    // Empty container pages: they become folders, no duplicate note.
    write_file(root, "2026年.md", "# 2026年\n".as_bytes());
    write_file(root, "2026年/3月.md", "# 3月\n".as_bytes());
    write_file(
        root,
        "2026年/3月/3月4日.md",
        "# 3月4日\n\n今天 **很好**。\n\n![](files/u1/pic.png)\n\n[video](files/u1/clip.mp4)\n"
            .as_bytes(),
    );
    write_file(root, "2026年/3月/files/u1/pic.png", b"png-bytes");
    write_file(root, "2026年/3月/files/u1/clip.mp4", b"mp4-bytes");

    // A page with children and its own text: folder + `正文` note.
    write_file(
        root,
        "华为笔记.md",
        "# 华为笔记\n\n本章节包含旧日记。\n".as_bytes(),
    );
    write_file(
        root,
        "华为笔记/2022.7.21.md",
        "# 2022.7.21\n\n旧日记正文。\n".as_bytes(),
    );
}

#[test]
fn imports_a_docmost_directory_with_folders_timestamps_and_attachments() {
    let (vault, mut conn) = file_vault();
    let export = tempdir().unwrap();
    write_export(export.path());
    assert!(is_docmost_export(export.path()));

    let vault_root = vault_root_for_connection(&conn).expect("file-backed vault");
    let stats = import_docmost(&mut conn, Some(&vault_root), export.path()).unwrap();
    assert_eq!(stats.files, 5);
    // 2026年, 3月, 3月4日, 华为笔记, 正文, 2022.7.21
    assert_eq!(stats.nodes, 6);
    assert_eq!(stats.blocks, 3);
    assert_eq!(stats.assets, 2);

    let folder_id: i64 = conn
        .query_row(
            "SELECT id FROM nodes WHERE type='folder' AND title='2026年' AND parent_id IS NULL",
            [],
            |row| row.get(0),
        )
        .unwrap();
    let (updated, note_type): (String, String) = conn
        .query_row(
            "SELECT updated_at, note_type FROM nodes WHERE id=?1",
            [folder_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .unwrap();
    assert_eq!(updated, "2026-03-02T16:44:51.473Z");
    assert_eq!(note_type, "text");

    // The empty container page never becomes a duplicate note.
    let duplicate: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM nodes WHERE type='note' AND title='2026年'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(duplicate, 0);

    // A leaf page is a note with its H1 stripped and attachment rewritten.
    let (body, parent): (String, i64) = conn
        .query_row(
            "SELECT b.content, n.parent_id FROM nodes n \
             JOIN blocks b ON b.node_id = n.id \
             WHERE n.title='3月4日'",
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .unwrap();
    assert!(
        !body.starts_with("# 3月4日"),
        "the H1 title is removed: {body}"
    );
    assert!(body.contains("今天 **很好**。"));
    assert!(
        body.contains("assets/"),
        "attachment href rewritten: {body}"
    );
    assert!(body.contains("video/mp4"), "file link becomes a card: {body}");
    assert!(!body.contains("files/u1"), "source path is gone: {body}");
    assert_eq!(parent, folder_id_of(&conn, "3月"));

    let note_id: i64 = conn
        .query_row(
            "SELECT id FROM nodes WHERE type='note' AND title='3月4日'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    let stored: String = conn
        .query_row(
            "SELECT path FROM attachments WHERE node_id=?1",
            [note_id],
            |row| row.get(0),
        )
        .unwrap();
    assert!(
        vault.path().join(&stored).is_file(),
        "attachment bytes copied into the vault: {stored}"
    );

    // Container page text is kept in a `正文` note inside the folder.
    let intro: String = conn
        .query_row(
            "SELECT b.content FROM nodes n JOIN blocks b ON b.node_id=n.id \
             WHERE n.title='正文'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(intro, "本章节包含旧日记。");
    let intro_parent: i64 = conn
        .query_row(
            "SELECT parent_id FROM nodes WHERE title='正文'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(intro_parent, folder_id_of(&conn, "华为笔记"));
}

#[test]
fn imports_a_docmost_zip_with_double_slashed_attachment_paths() {
    let (_vault, mut conn) = file_vault();
    let export = tempdir().unwrap();
    let zip_path = export.path().join("日记-space-export.zip");
    let file = fs::File::create(&zip_path).unwrap();
    let mut zip = zip::ZipWriter::new(file);
    let options = zip::write::SimpleFileOptions::default();

    let manifest = json!({
        "pages": {
            "A.md": page("a", None, "2026-01-01T00:00:00.000Z"),
            "A/child.md": page("a1", Some("A.md"), "2026-01-02T00:00:00.000Z")
        }
    });
    for (name, bytes) in [
        ("docmost-metadata.json", manifest.to_string().into_bytes()),
        ("A.md", b"# A\n".to_vec()),
        (
            "A/child.md",
            "# child\n\n![](files/u1/pic.png)\n".as_bytes().to_vec(),
        ),
        // Docmost writes a duplicated separator before `files`.
        ("A//files/u1/pic.png", b"png-bytes".to_vec()),
    ] {
        zip.start_file(name, options).unwrap();
        zip.write_all(&bytes).unwrap();
    }
    zip.finish().unwrap();

    assert!(is_docmost_export(&zip_path));
    let vault_root = vault_root_for_connection(&conn).expect("file-backed vault");
    let stats = import_docmost(&mut conn, Some(&vault_root), &zip_path).unwrap();
    assert_eq!(stats.nodes, 2);
    assert_eq!(stats.assets, 1);

    let body: String = conn
        .query_row(
            "SELECT b.content FROM nodes n JOIN blocks b ON b.node_id=n.id \
             WHERE n.title='child'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert!(body.contains("assets/"), "zip attachment rewritten: {body}");
}

#[test]
fn preserves_docmost_callouts_and_toggle_details_and_rewrites_their_attachments() {
    let (_vault, mut conn) = file_vault();
    let export = tempdir().unwrap();
    let manifest = json!({
        "pages": {
            "特殊格式.md": page("a", None, "2026-02-03T04:05:06.000Z")
        }
    });
    write_file(
        export.path(),
        "docmost-metadata.json",
        manifest.to_string().as_bytes(),
    );
    let body = "# 特殊格式

<details markdown=\"1\">
<summary>还有一个事。</summary>

事情内容

![图](files/u1/pic.png)

</details>

:::info
信息

![](files/u2/pic2.png)
:::

:::warning
小心
:::
";
    write_file(export.path(), "特殊格式.md", body.as_bytes());
    write_file(export.path(), "files/u1/pic.png", b"png-1");
    write_file(export.path(), "files/u2/pic2.png", b"png-2");

    let vault_root = vault_root_for_connection(&conn).expect("file-backed vault");
    let stats = import_docmost(&mut conn, Some(&vault_root), export.path()).unwrap();
    assert_eq!(stats.nodes, 1);
    assert_eq!(stats.assets, 2);

    let stored: String = conn
        .query_row(
            "SELECT b.content FROM nodes n JOIN blocks b ON b.node_id=n.id              WHERE n.title='特殊格式'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert!(stored.contains("<details markdown=\"1\">"), "{stored}");
    assert!(stored.contains("<summary>还有一个事。</summary>"), "{stored}");
    assert!(stored.contains("事情内容"), "{stored}");
    assert!(stored.contains("</details>"), "{stored}");
    assert!(stored.contains(":::info"), "{stored}");
    assert!(stored.contains("信息"), "{stored}");
    assert!(stored.contains(":::"), "{stored}");
    assert!(stored.contains(":::warning"), "{stored}");
    assert!(!stored.contains("files/u1/pic.png"), "{stored}");
    assert!(!stored.contains("files/u2/pic2.png"), "{stored}");
    assert_eq!(stored.matches("assets/").count(), 2, "{stored}");
}

/// Optional end-to-end check against a real export:
/// `ZNOTES_DOCMOST_SAMPLE=... cargo test -p znotes-core --test docmost -- --ignored`.
#[test]
#[ignore = "needs ZNOTES_DOCMOST_SAMPLE pointing at a real Docmost export"]
fn imports_a_real_docmost_export_when_provided() {
    let Ok(sample) = std::env::var("ZNOTES_DOCMOST_SAMPLE") else {
        return;
    };
    let (_vault, mut conn) = file_vault();
    let vault_root = vault_root_for_connection(&conn).expect("file-backed vault");
    let stats = import_docmost(&mut conn, Some(&vault_root), Path::new(&sample)).unwrap();
    eprintln!("docmost sample stats: {stats:?}");

    assert_eq!(stats.files, 92);
    // 83 leaf notes + 9 container folders + one `正文` note.
    assert_eq!(stats.nodes, 93);
    assert!(stats.assets >= 65, "attachments imported: {}", stats.assets);

    // Percent-encoded manifest keys decode into the real Chinese titles.
    let found: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM nodes WHERE title='7月13日'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(found, 1);
    let body: String = conn
        .query_row(
            "SELECT b.content FROM nodes n JOIN blocks b ON b.node_id=n.id \
             WHERE n.title='7月13日'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert!(body.contains("assets/"), "real image rewritten: {body}");

    let video_body: String = conn
        .query_row(
            "SELECT b.content FROM nodes n JOIN blocks b ON b.node_id=n.id \
             WHERE n.title='3月4日'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert!(
        video_body.contains("\"video/mp4\""),
        "real video becomes a card: {video_body}"
    );
}

fn folder_id_of(conn: &Connection, title: &str) -> i64 {
    conn.query_row(
        "SELECT id FROM nodes WHERE type='folder' AND title=?1",
        [title],
        |row| row.get(0),
    )
    .unwrap()
}
