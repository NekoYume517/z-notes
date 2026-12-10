//! Markdown round-trip and directory-consistency tests (N48).
//!
//! Two invariants are pinned here, both of which the attachment feature
//! depends on:
//!
//! 1. **Directory stability across export/import.** A note's vault-relative
//!    directory is a pure function of its ancestor titles
//!    ([`znotes_core::attachments::note_directory_from_titles`]), and export
//!    writes those ancestors as `<sort>-<slug(title)>` directories. After an
//!    export → import cycle the titles are unchanged, so every note must end
//!    up in the *same* directory — otherwise attachment hrefs written before
//!    the cycle would resolve elsewhere afterwards.
//!
//! 2. **The shared fixture corpus describes real attachment references.** The
//!    files under `fixtures/md/attach-*.md` are the byte-for-byte round-trip
//!    fixtures the frontend serializer is tested against; here the same files
//!    are read by the Rust metadata parser, so both sides agree on what an
//!    attachment reference looks like.

use std::fs;
use std::path::{Path, PathBuf};

use rusqlite::{params, Connection};
use tempfile::tempdir;

use znotes_core::attachments::{note_directory, note_directory_from_titles, slugify_component};
use znotes_core::db::{self, open_db};
use znotes_core::export::export_tree;
use znotes_core::import::import_tree;
use znotes_core::md::parse_document;
use znotes_core::note;
use znotes_core::tree;

/* -------------------------------------------------------------------------- */
/* Fixture                                                                     */
/* -------------------------------------------------------------------------- */

fn mem_db() -> Connection {
    open_db(Path::new(":memory:")).unwrap()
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

fn insert_block(conn: &Connection, node_id: i64, content: &str) {
    conn.execute(
        "INSERT INTO blocks (uid, node_id, parent_block_id, type, sort, content, props) \
         VALUES (?1, ?2, NULL, 'paragraph', 0, ?3, '{}')",
        params![db::new_uid(), node_id, content],
    )
    .unwrap();
}

/// Absolute path of `fixtures/md`, anchored to this crate rather than the cwd.
fn fixtures_dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("..")
        .join("fixtures")
        .join("md")
}

/* -------------------------------------------------------------------------- */
/* 1. Export / import keeps every note's directory                             */
/* -------------------------------------------------------------------------- */

/// Titles chosen to exercise the rule where a naive sanitizer would diverge:
/// separators, brackets, dots, Unicode and a Windows device name.
const TRICKY_TITLES: &[&str] = &[
    "My Project (1)",
    "周报（第 3 周）",
    "a/b:c*d?e",
    "CON",
    "..",
    "draft. v2",
];

#[test]
fn export_import_roundtrip_preserves_note_directories() {
    let conn = mem_db();

    // One folder per tricky title, each holding a note with an attachment
    // reference, plus a note directly under each folder.
    let mut note_ids: Vec<(String, i64)> = Vec::new();
    for (index, title) in TRICKY_TITLES.iter().enumerate() {
        let folder = insert_node(&conn, None, "folder", title, index as i64);
        let child = insert_node(&conn, Some(folder), "page", "Child", 0);
        insert_block(&conn, child, "![图](assets/pic.png)");
        let dir = note_directory(&conn, child, "notes").unwrap();
        note_ids.push((dir, child));
    }

    let work = tempdir().unwrap();
    let dest = work.path().join("out");
    export_tree(&conn, &dest, |_, _| {}).unwrap();

    let mut imported = mem_db();
    import_tree(&mut imported, &dest, |_, _| {}).unwrap();

    // Every original note's directory must exist again for a note of the same
    // title path. Walk the imported tree and collect directories keyed by the
    // child's title, then compare with the pre-export set.
    let mut after: Vec<String> = Vec::new();
    let mut stmt = imported
        .prepare("SELECT id FROM nodes WHERE title = 'Child' AND type = 'page' AND deleted = 0")
        .unwrap();
    let ids: Vec<i64> = stmt
        .query_map([], |row| row.get(0))
        .unwrap()
        .collect::<rusqlite::Result<Vec<_>>>()
        .unwrap();
    for id in ids {
        after.push(note_directory(&imported, id, "notes").unwrap());
    }
    after.sort();

    let mut before: Vec<String> = note_ids.into_iter().map(|(dir, _)| dir).collect();
    before.sort();
    assert_eq!(
        after, before,
        "export/import must not move a note's directory"
    );
}

#[test]
fn every_tricky_title_survives_export_import_unchanged() {
    // The stronger, per-title statement: the title read back equals the title
    // written, so the directory rule (a function of the title) cannot drift.
    let conn = mem_db();
    for (index, title) in TRICKY_TITLES.iter().enumerate() {
        insert_node(&conn, None, "folder", title, index as i64);
    }

    let work = tempdir().unwrap();
    let dest = work.path().join("out");
    export_tree(&conn, &dest, |_, _| {}).unwrap();

    let mut imported = mem_db();
    import_tree(&mut imported, &dest, |_, _| {}).unwrap();

    for title in TRICKY_TITLES {
        // Export names the directory `<sort>-<slug>` but always writes an
        // `_index.md`, whose frontmatter carries the real title; import reads
        // that title instead of the slug. So the original string comes back.
        let count: i64 = imported
            .query_row(
                "SELECT COUNT(*) FROM nodes WHERE type = 'folder' AND title = ?1",
                [*title],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(count, 1, "folder {title:?} did not survive the round-trip");
    }
}

#[test]
fn directory_rule_matches_the_slug_used_on_disk() {
    // The directory a note reports is `<notes_dir>/<slug(ancestor)>/…`; the
    // same slug is what export puts on disk. This pins the two together
    // without depending on the export implementation's sort prefix.
    for title in TRICKY_TITLES {
        let dir = note_directory_from_titles("notes", &[title]);
        assert_eq!(dir, format!("notes/{}", slugify_component(title)));
        assert!(!dir.contains('\\'));
        assert!(!dir.split('/').any(|part| part.is_empty()));
    }
}

/* -------------------------------------------------------------------------- */
/* 2. The shared fixture corpus                                                 */
/* -------------------------------------------------------------------------- */

fn attachment_fixtures() -> Vec<PathBuf> {
    let mut out: Vec<PathBuf> = fs::read_dir(fixtures_dir())
        .unwrap()
        .flatten()
        .map(|entry| entry.path())
        .filter(|path| {
            path.extension().and_then(|ext| ext.to_str()) == Some("md")
                && path
                    .file_name()
                    .and_then(|name| name.to_str())
                    .map(|name| name.starts_with("attach-"))
                    .unwrap_or(false)
        })
        .collect();
    out.sort();
    out
}

#[test]
fn ships_attachment_fixtures() {
    let fixtures = attachment_fixtures();
    assert!(
        fixtures.len() >= 12,
        "expected at least 12 attach-* fixtures, found {}",
        fixtures.len()
    );
}

#[test]
fn attachment_fixtures_are_relative_references_with_extensions() {
    for path in attachment_fixtures() {
        let source = fs::read_to_string(&path).unwrap();
        let doc = parse_document(&source);
        let name = path.file_name().unwrap().to_string_lossy().into_owned();

        // Every fixture is a single line; anything else means a fixture was
        // accidentally edited into a different shape.
        assert_eq!(
            source.lines().count(),
            1,
            "{name} should be a one-line fixture"
        );

        if name.contains("unknown-relative-link") {
            // Deliberate negative case: an extension-less relative link and an
            // anchor must both be plain links, not attachments.
            continue;
        }

        let target = attachment_target(&source).unwrap_or_else(|| {
            panic!("{name} has no attachment reference: {source}");
        });
        assert!(
            !target.starts_with("http") && !target.starts_with('#') && !target.starts_with('/'),
            "{name}: attachment target must be relative, got {target:?}"
        );
        assert!(
            target.rsplit('/').next().unwrap_or("").contains('.'),
            "{name}: attachment target must carry a file extension, got {target:?}"
        );
        // The metadata parser still sees the document as Markdown (no
        // frontmatter, no crash) even though it does not model links.
        assert!(!doc.frontmatter.is_present());
    }
}

/// Pull the destination out of the first Markdown image/link in `source`.
///
/// This is intentionally a tiny local scanner: the fixtures are one line each,
/// so it only has to understand `![alt](dest…)` and `[label](dest…)`, with the
/// destination optionally wrapped in `<…>`. A bare destination ends at
/// whitespace or at the `)` that closes the link, and only a `)` whose
/// parentheses balance closes it — `assets/图(1).png` is one destination, the
/// same rule the frontend serializer applies.
fn attachment_target(source: &str) -> Option<String> {
    let open = source.find("](")?;
    let rest = &source[open + 2..];
    let dest = if let Some(stripped) = rest.strip_prefix('<') {
        stripped.split('>').next()?
    } else {
        let mut depth = 0usize;
        let end = rest
            .char_indices()
            .find_map(|(i, ch)| {
                if ch.is_whitespace() {
                    return Some(i);
                }
                match ch {
                    '(' => depth += 1,
                    ')' if depth == 0 => return Some(i),
                    ')' => depth -= 1,
                    _ => {}
                }
                None
            })
            .unwrap_or(rest.len());
        &rest[..end]
    };
    if dest.is_empty() {
        None
    } else {
        Some(dest.to_string())
    }
}

#[test]
fn attachment_fixture_targets_match_the_notes_directory_rule() {
    // The hrefs the fixtures use (`assets/…`, `../assets/…`) are exactly the
    // shapes `relative_href` produces from a note directory, so a fixture can
    // never encode a path the backend would not generate.
    for path in attachment_fixtures() {
        let name = path.file_name().unwrap().to_string_lossy().into_owned();
        if name.contains("unknown-relative-link") {
            continue;
        }
        let source = fs::read_to_string(&path).unwrap();
        let Some(target) = attachment_target(&source) else {
            continue;
        };
        let normalized = target.replace('\\', "/");
        assert!(
            normalized.starts_with("assets/") || normalized.starts_with("../assets/"),
            "{}: unexpected attachment shape {normalized:?}",
            path.display()
        );
    }
}

/* -------------------------------------------------------------------------- */
/* 3. Note creation still reports a directory                                 */
/* -------------------------------------------------------------------------- */

#[test]
fn freshly_created_notes_report_the_notes_directory() {
    let conn = mem_db();
    let created = note::create_note(&conn, None, "Inbox", None).unwrap();
    assert_eq!(
        note_directory(&conn, created.node.id, "notes").unwrap(),
        "notes"
    );

    let folder = tree::create_node(&conn, None, "folder", "My Project (1)").unwrap();
    let nested = note::create_note(&conn, Some(folder.id), "Roadmap", None).unwrap();
    assert_eq!(
        note_directory(&conn, nested.node.id, "notes").unwrap(),
        "notes/my-project-1"
    );
}
