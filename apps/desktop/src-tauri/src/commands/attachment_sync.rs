//! Upload desktop vault attachments to the signed-in account's server.
//!
//! The note body syncs through the vault snapshot, but pasted images/files
//! live only in the local SQLite `blobs` table. The web workspace and share
//! pages resolve Markdown references like `assets/<name>` through the server's
//! attachment endpoints, so the desktop pushes each local attachment once and
//! re-checks periodically:
//!
//! * [`collect_local_attachments`] reads every live note's attachment bytes
//!   from `attachments` joined to `blobs` (de-duplicated by stored name);
//! * [`upload_local_attachments`] fetches the account manifest
//!   (`GET /api/vault/attachments`), compares BLAKE3 hashes and uploads only
//!   missing/changed files (`PUT /api/vault/attachments/{name}?note_uid=…`);
//! * failures are reported (not thrown) per file so the live worker's next
//!   pass retries them; transport errors bubble up to the same retry loop.
//!
//! The live worker calls this on connect (so existing attachments upload on
//! first sync), every [`ATTACHMENT_SYNC_INTERVAL_MS`], and immediately after
//! a local import (via `vault_sync::notify_attachments_changed`).

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};

use rusqlite::Connection;

use super::devices;
use super::{AppError, ErrorCode};
use znotes_core::db;
use znotes_core::transport::ServerEndpoint;

/// How often the live worker re-checks for attachments missing on the server.
pub(crate) const ATTACHMENT_SYNC_INTERVAL_MS: u64 = 5_000;
/// Manifest path (GET) and upload path prefix (PUT `{prefix}/{name}`).
pub(crate) const ATTACHMENTS_PATH: &str = "/api/vault/attachments";

/// One local attachment ready for upload.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct LocalAttachment {
    /// Stored file name (basename of the vault path), the `assets/<name>`
    /// reference written into Markdown.
    pub(crate) name: String,
    /// BLAKE3 content hash (same value the server computes).
    pub(crate) hash: String,
    pub(crate) mime: Option<String>,
    pub(crate) size: i64,
    /// Snapshot uid of the note that owns the row (optional metadata).
    pub(crate) note_uid: Option<String>,
    pub(crate) bytes: Vec<u8>,
}

/// Outcome of one upload pass.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(crate) struct AttachmentUploadReport {
    pub(crate) uploaded: usize,
    pub(crate) skipped: usize,
    pub(crate) failed: usize,
    pub(crate) failed_names: Vec<String>,
}

/// Percent-encode one URL path/query component.
pub(crate) fn url_encode_component(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for byte in raw.bytes() {
        let keep = byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'.' | b'_' | b'~');
        if keep {
            out.push(byte as char);
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

/// Collect every live note's attachment bytes, one entry per stored name.
///
/// Rows without a readable blob (legacy rows not yet backfilled) are skipped;
/// if two notes somehow use the same stored name the first row wins (names are
/// content-addressed by the importer, so this only affects legacy data).
pub(crate) fn collect_local_attachments(db_path: &str) -> Result<Vec<LocalAttachment>, AppError> {
    if !Path::new(db_path).exists() {
        return Ok(Vec::new());
    }
    let conn = db::open_db(db_path).map_err(|error| {
        AppError::with_detail(ErrorCode::Io, "无法读取附件数据库", error.to_string())
    })?;
    let mut stmt = conn
        .prepare(
            "SELECT a.path, a.mime, a.size, COALESCE(NULLIF(a.blob_hash, ''), a.hash), b.data, n.uid \
             FROM attachments a \
             JOIN nodes n ON n.id = a.node_id \
             LEFT JOIN blobs b ON b.hash = COALESCE(NULLIF(a.blob_hash, ''), a.hash) \
             WHERE n.deleted = 0 AND n.type = 'note' \
             ORDER BY a.id ASC",
        )
        .map_err(|error| {
            AppError::with_detail(ErrorCode::Io, "无法读取附件列表", error.to_string())
        })?;
    let rows = stmt
        .query_map([], |row| {
            let path: String = row.get(0)?;
            let mime: Option<String> = row.get(1)?;
            let size: i64 = row.get(2)?;
            let hash: String = row.get(3)?;
            let data: Option<Vec<u8>> = row.get(4)?;
            let note_uid: Option<String> = row.get(5)?;
            Ok((path, mime, size, hash, data, note_uid))
        })
        .map_err(|error| {
            AppError::with_detail(ErrorCode::Io, "无法读取附件列表", error.to_string())
        })?;

    let vault_root = Path::new(db_path)
        .parent()
        .and_then(Path::parent)
        .map(Path::to_path_buf);
    let mut seen: HashSet<String> = HashSet::new();
    let mut out: Vec<LocalAttachment> = Vec::new();
    for row in rows {
        let Ok((path, mime, size, hash, data, note_uid)) = row else {
            continue;
        };
        let name = path
            .rsplit(['/', '\\'])
            .next()
            .unwrap_or("")
            .trim()
            .to_string();
        if name.is_empty() || !seen.insert(name.clone()) {
            continue;
        }
        // Legacy rows (or a deleted blob) may still have their bytes in the
        // cache/legacy file: fall back to the core reader so existing
        // attachments upload on first sync too.
        let (hash, bytes) = match data {
            Some(bytes) => (hash, bytes),
            None => {
                let Some(root) = vault_root.as_deref() else {
                    continue;
                };
                let Ok(Some(found)) =
                    znotes_core::attachments::read_attachment_bytes_for_path(&conn, root, &path)
                else {
                    continue;
                };
                (
                    znotes_core::attachments::content_hash(&found.bytes),
                    found.bytes,
                )
            }
        };
        let size = i64::try_from(bytes.len()).unwrap_or(size.max(0));
        out.push(LocalAttachment {
            name,
            hash,
            mime,
            size,
            note_uid: note_uid.filter(|uid| !uid.trim().is_empty()),
            bytes,
        });
    }
    out.sort_by(|a, b| a.name.cmp(&b.name));
    Ok(out)
}

/// One attachment entry from the server manifest
/// (`{ "attachments": [{ "name", "hash", "mime", "size", "note_uid" }] }`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct RemoteAttachmentMeta {
    pub(crate) name: String,
    pub(crate) hash: String,
    pub(crate) mime: Option<String>,
    #[allow(dead_code)]
    pub(crate) size: i64,
    #[allow(dead_code)]
    pub(crate) note_uid: Option<String>,
}

/// Parse the server manifest, skipping malformed rows (and duplicate names).
pub(crate) fn parse_manifest(body: &[u8]) -> Vec<RemoteAttachmentMeta> {
    let mut out = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    let Ok(value) = serde_json::from_slice::<serde_json::Value>(body) else {
        return out;
    };
    let Some(rows) = value.get("attachments").and_then(|v| v.as_array()) else {
        return out;
    };
    for row in rows {
        let Some(name) = row
            .get("name")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|value| !value.is_empty())
        else {
            continue;
        };
        let Some(hash) = row
            .get("hash")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|value| !value.is_empty())
        else {
            continue;
        };
        if !seen.insert(name.to_string()) {
            continue;
        }
        let mime = row
            .get("mime")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(str::to_string);
        let size = row.get("size").and_then(|v| v.as_i64()).unwrap_or(0);
        let note_uid = row
            .get("note_uid")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(str::to_string);
        out.push(RemoteAttachmentMeta {
            name: name.to_string(),
            hash: hash.to_string(),
            mime,
            size,
            note_uid,
        });
    }
    out
}

/// Parse the server manifest reply (`{ "attachments": [{ "name", "hash" }] }`).
pub(crate) fn parse_manifest_hashes(body: &[u8]) -> HashMap<String, String> {
    parse_manifest(body)
        .into_iter()
        .map(|meta| (meta.name, meta.hash))
        .collect()
}

/// Attachments whose content hash is missing or different on the server.
pub(crate) fn pending_attachments<'a>(
    local: &'a [LocalAttachment],
    remote_hashes: &HashMap<String, String>,
) -> Vec<&'a LocalAttachment> {
    local
        .iter()
        .filter(|attachment| {
            remote_hashes.get(&attachment.name) != Some(&attachment.hash)
        })
        .collect()
}

/// Upload every pending local attachment against an already-fetched manifest.
///
/// Returns `(uploaded, skipped, failed, failed_names)`.
fn upload_pending(
    endpoint: &ServerEndpoint,
    bearer: &str,
    local: &[LocalAttachment],
    remote_hashes: &HashMap<String, String>,
) -> Result<(usize, usize, usize, Vec<String>), AppError> {
    let pending = pending_attachments(local, remote_hashes);
    let skipped = local.len() - pending.len();
    let mut uploaded = 0usize;
    let mut failed = 0usize;
    let mut failed_names: Vec<String> = Vec::new();
    for attachment in pending {
        let mut path = format!(
            "{ATTACHMENTS_PATH}/{}",
            url_encode_component(&attachment.name)
        );
        if let Some(note_uid) = attachment.note_uid.as_deref() {
            path.push_str(&format!("?note_uid={}", url_encode_component(note_uid)));
        }
        let content_type = attachment
            .mime
            .as_deref()
            .filter(|value| !value.trim().is_empty())
            .unwrap_or("application/octet-stream");
        let response = devices::http_request_raw(
            endpoint,
            "PUT",
            &path,
            Some(bearer),
            Some((content_type, &attachment.bytes)),
            Some("application/json"),
        )
        .map_err(|error| devices::network_failure(endpoint, error))?;
        match response.status {
            200..=299 => uploaded += 1,
            401 => {
                return Err(AppError::with_detail(
                    ErrorCode::InvalidQuery,
                    "登录状态已失效，请重新登录",
                    "http_401",
                ))
            }
            _ => {
                failed += 1;
                failed_names.push(attachment.name.clone());
            }
        }
    }
    Ok((uploaded, skipped, failed, failed_names))
}

/// Fetch the account manifest, then upload every local attachment the server
/// does not already have with the same BLAKE3 hash.
#[allow(dead_code)]
pub(crate) fn upload_local_attachments(
    endpoint: &ServerEndpoint,
    bearer: &str,
    db_path: &str,
) -> Result<AttachmentUploadReport, AppError> {
    let local = collect_local_attachments(db_path)?;
    if local.is_empty() {
        return Ok(AttachmentUploadReport::default());
    }
    let response = devices::http_request(endpoint, "GET", ATTACHMENTS_PATH, Some(bearer), None)
        .map_err(|error| devices::network_failure(endpoint, error))?;
    match response.status {
        200..=299 => {}
        401 => {
            return Err(AppError::with_detail(
                ErrorCode::InvalidQuery,
                "登录状态已失效，请重新登录",
                "http_401",
            ))
        }
        status => return Err(devices::http_error(status, &response.body)),
    }
    let remote_hashes = parse_manifest_hashes(&response.body);
    let (uploaded, skipped, failed, failed_names) =
        upload_pending(endpoint, bearer, &local, &remote_hashes)?;
    Ok(AttachmentUploadReport {
        uploaded,
        skipped,
        failed,
        failed_names,
    })
}

/// Outcome of one two-way attachment sync pass (upload + download).
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(crate) struct AttachmentSyncReport {
    pub(crate) uploaded: usize,
    pub(crate) skipped: usize,
    pub(crate) failed: usize,
    pub(crate) failed_names: Vec<String>,
    /// Server attachments downloaded and imported into local notes.
    pub(crate) downloaded: usize,
    /// Local numeric ids of notes that received a downloaded attachment.
    pub(crate) downloaded_note_ids: Vec<i32>,
    /// Snapshot uids of those notes.
    pub(crate) downloaded_note_uids: Vec<String>,
}

const ASSET_PREFIX: &str = "assets/";

/// Scan a block body for every `assets/<name>` reference token. The token
/// after `assets/` accepts Unicode alphanumerics plus [`-_.`] (matching
/// `slug_component` / `slugify_component`, so Chinese file names like
/// `图片-1234abcd.png` are scanned) and drops trailing dots so punctuation
/// after a link (`assets/a.png.`) still resolves. Deduplicated, in order of
/// first appearance.
pub(crate) fn extract_asset_references(content: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let mut search_from = 0usize;
    while search_from < content.len() {
        let Some(offset) = content[search_from..].find(ASSET_PREFIX) else {
            break;
        };
        let start = search_from + offset;
        let before_ok = content[..start]
            .chars()
            .next_back()
            .map_or(true, |ch| !(ch.is_alphanumeric() || ch == '_' || ch == '-'));
        let name_start = start + ASSET_PREFIX.len();
        let rest = &content[name_start..];
        let mut token_len = 0usize;
        let mut next_char: Option<char> = None;
        for ch in rest.chars() {
            if ch.is_alphanumeric() || matches!(ch, '-' | '_' | '.') {
                token_len += ch.len_utf8();
            } else {
                next_char = Some(ch);
                break;
            }
        }
        let after_ok = next_char != Some('/');
        let token = rest[..token_len].trim_end_matches('.');
        if before_ok && after_ok && !token.is_empty() {
            let owned = token.to_string();
            if !out.contains(&owned) {
                out.push(owned);
            }
        }
        search_from = name_start;
    }
    out
}

/// Scan a block body for `assets/<name>` references that match a manifest
/// name (token and boundary rules live in [`extract_asset_references`]).
pub(crate) fn scan_asset_references(
    content: &str,
    manifest_names: &HashSet<&str>,
) -> Vec<String> {
    extract_asset_references(content)
        .into_iter()
        .filter(|name| manifest_names.contains(name.as_str()))
        .collect()
}

/// Outcome of one local attachment-row repair pass.
#[allow(dead_code)]
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(crate) struct AttachmentRepairReport {
    /// Attachment rows restored (blob + row + cache file) from local bytes.
    pub(crate) repaired: usize,
    /// Referenced attachments whose row and blob were already healthy.
    pub(crate) skipped: usize,
    /// Referenced attachments whose bytes could not be found/imported.
    pub(crate) missing: usize,
    pub(crate) missing_names: Vec<String>,
}

/// Every `<vault>/.znotes/cache/attachments/<id>` directory, ordered by note
/// id (old note-id residue is scanned after the current note's own cache).
fn cached_attachment_note_dirs(vault_root: &Path) -> Vec<(i64, PathBuf)> {
    let cache_root = vault_root
        .join(".znotes")
        .join("cache")
        .join("attachments");
    let mut dirs: Vec<(i64, PathBuf)> = Vec::new();
    let Ok(entries) = std::fs::read_dir(&cache_root) else {
        return dirs;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_dir() {
            continue;
        }
        let label = entry.file_name().to_string_lossy().into_owned();
        dirs.push((label.parse::<i64>().unwrap_or(i64::MIN), path));
    }
    dirs.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.cmp(&b.1)));
    dirs
}

fn read_candidate_file(path: &Path) -> Option<Vec<u8>> {
    if path.is_file() {
        std::fs::read(path).ok()
    } else {
        None
    }
}

/// Locate the bytes of `name` somewhere inside the vault: the note's own
/// cache directory first, then any other note's cache (a stale note id left
/// over from an older database), then the vault-root `assets/` directory and
/// the note's legacy importer/exporter directories. Never leaves the vault.
fn find_local_attachment_bytes(
    vault_root: &Path,
    vault: Option<&znotes_core::vault::Vault>,
    conn: &Connection,
    note_id: i64,
    name: &str,
    cache_dirs: &[(i64, PathBuf)],
) -> Option<Vec<u8>> {
    let current = vault_root
        .join(".znotes")
        .join("cache")
        .join("attachments")
        .join(note_id.to_string())
        .join("assets")
        .join(name);
    if let Some(bytes) = read_candidate_file(&current) {
        return Some(bytes);
    }
    for (other_id, dir) in cache_dirs {
        if *other_id == note_id {
            continue;
        }
        if let Some(bytes) = read_candidate_file(&dir.join("assets").join(name)) {
            return Some(bytes);
        }
    }
    let vault = vault?;
    if let Ok(path) = vault.resolve(format!("assets/{name}")) {
        if let Some(bytes) = read_candidate_file(&path) {
            return Some(bytes);
        }
    }
    if let Ok(config) = vault.load_config() {
        if let Ok((importer_dir, exporter_dir)) =
            znotes_core::attachments::note_directory_variants(conn, note_id, &config.notes_dir)
        {
            for dir in [importer_dir, exporter_dir] {
                if dir.is_empty() {
                    continue;
                }
                if let Ok(path) = vault.resolve(format!("{dir}/assets/{name}")) {
                    if let Some(bytes) = read_candidate_file(&path) {
                        return Some(bytes);
                    }
                }
            }
        }
    }
    None
}

fn attachment_row_has_blob(conn: &Connection, row: &znotes_core::db::Attachment) -> bool {
    let hash = row
        .blob_hash
        .clone()
        .filter(|hash| !hash.is_empty())
        .unwrap_or_else(|| row.hash.clone());
    !hash.is_empty() && db::blob_exists(conn, &hash).unwrap_or(false)
}

/// Restore missing `attachments` rows (and their blob + cache copy) for live
/// notes whose bodies still reference `assets/<name>`.
///
/// Earlier builds dropped every attachment row of a note whenever a vault
/// snapshot was applied, leaving the shared `blobs` and the disposable cache
/// files behind. This pass scans live note blocks for `assets/<name>`
/// references and, when the note's row or blob is missing, imports the bytes
/// found in the cache (the note's own directory or another note's leftover
/// directory) or a legacy file under the exact stored name. Healthy rows are
/// left untouched, missing bytes are counted and skipped, and a single
/// failure never aborts the pass. Only local DB/cache files are touched.
pub(crate) fn repair_local_attachments(db_path: &str) -> Result<AttachmentRepairReport, AppError> {
    if !Path::new(db_path).exists() {
        return Ok(AttachmentRepairReport::default());
    }
    let conn = db::open_db(db_path).map_err(|error| {
        AppError::with_detail(ErrorCode::Io, "无法读取附件数据库", error.to_string())
    })?;
    let vault_root = znotes_core::recovery::vault_root_for_db(db_path);

    // Collect referenced `(note_id, name)` pairs from live note blocks.
    let mut refs: Vec<(i64, String)> = Vec::new();
    {
        let mut stmt = conn
            .prepare(
                "SELECT n.id, b.content \
                 FROM nodes n JOIN blocks b ON b.node_id = n.id \
                 WHERE n.deleted = 0 AND n.type = 'note' \
                 ORDER BY n.id, b.sort, b.id",
            )
            .map_err(|error| {
                AppError::with_detail(ErrorCode::Io, "无法读取笔记正文", error.to_string())
            })?;
        let rows = stmt
            .query_map([], |row| Ok((row.get::<_, i64>(0)?, row.get::<_, String>(1)?)))
            .map_err(|error| {
                AppError::with_detail(ErrorCode::Io, "无法读取笔记正文", error.to_string())
            })?;
        let mut seen: HashSet<(i64, String)> = HashSet::new();
        for row in rows.flatten() {
            let (note_id, content) = row;
            for name in extract_asset_references(&content) {
                if !znotes_core::attachments::valid_stored_name(&name) {
                    continue;
                }
                if seen.insert((note_id, name.clone())) {
                    refs.push((note_id, name));
                }
            }
        }
    }
    let mut report = AttachmentRepairReport::default();
    if refs.is_empty() {
        return Ok(report);
    }

    let vault = znotes_core::vault::Vault::open(&vault_root).ok();
    let cache_dirs = cached_attachment_note_dirs(&vault_root);
    let mut rows_by_note: HashMap<i64, Vec<znotes_core::db::Attachment>> = HashMap::new();
    for (note_id, name) in refs {
        if !rows_by_note.contains_key(&note_id) {
            let rows = db::attachments_for_node(&conn, note_id).map_err(|error| {
                AppError::with_detail(ErrorCode::Io, "无法读取附件列表", error.to_string())
            })?;
            rows_by_note.insert(note_id, rows);
        }
        let existing_row = rows_by_note[&note_id]
            .iter()
            .find(|row| znotes_core::attachments::basename(&row.path) == name)
            .cloned();
        if existing_row
            .as_ref()
            .is_some_and(|row| attachment_row_has_blob(&conn, row))
        {
            report.skipped += 1;
            continue;
        }
        let Some(bytes) = find_local_attachment_bytes(
            &vault_root,
            vault.as_ref(),
            &conn,
            note_id,
            &name,
            &cache_dirs,
        ) else {
            report.missing += 1;
            if !report.missing_names.contains(&name) {
                report.missing_names.push(name);
            }
            continue;
        };
        let mime = znotes_core::attachments::mime_for_file_name(&name);
        match znotes_core::attachments::import_attachment_named(
            &conn,
            &vault_root,
            note_id,
            &name,
            mime,
            &bytes,
        ) {
            Ok(imported) => {
                report.repaired += 1;
                if let Some(rows) = rows_by_note.get_mut(&note_id) {
                    if let Some(pos) = rows
                        .iter()
                        .position(|row| row.id == imported.attachment.id)
                    {
                        rows[pos] = imported.attachment;
                    } else {
                        rows.push(imported.attachment);
                    }
                }
            }
            Err(_) => {
                report.missing += 1;
                if !report.missing_names.contains(&name) {
                    report.missing_names.push(name);
                }
            }
        }
    }
    Ok(report)
}

/// Map each manifest attachment name referenced by a live local note to the
/// `(note_id, note_uid)` pairs that reference it.
fn local_attachment_references(
    db_path: &str,
    manifest: &[RemoteAttachmentMeta],
) -> Result<HashMap<String, Vec<(i64, Option<String>)>>, AppError> {
    let manifest_names: HashSet<&str> = manifest.iter().map(|meta| meta.name.as_str()).collect();
    if manifest_names.is_empty() {
        return Ok(HashMap::new());
    }
    let conn = db::open_db(db_path).map_err(|error| {
        AppError::with_detail(ErrorCode::Io, "无法读取附件数据库", error.to_string())
    })?;
    let mut stmt = conn
        .prepare(
            "SELECT n.id, n.uid, b.content \
             FROM nodes n JOIN blocks b ON b.node_id = n.id \
             WHERE n.deleted = 0 AND n.type = 'note' \
             ORDER BY n.id, b.sort, b.id",
        )
        .map_err(|error| {
            AppError::with_detail(ErrorCode::Io, "无法读取笔记正文", error.to_string())
        })?;
    let rows = stmt
        .query_map([], |row| {
            Ok((
                row.get::<_, i64>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
            ))
        })
        .map_err(|error| {
            AppError::with_detail(ErrorCode::Io, "无法读取笔记正文", error.to_string())
        })?;
    let mut out: HashMap<String, Vec<(i64, Option<String>)>> = HashMap::new();
    for row in rows.flatten() {
        let (note_id, uid, content) = row;
        for name in scan_asset_references(&content, &manifest_names) {
            let entry = out.entry(name).or_default();
            if !entry.iter().any(|(id, _)| *id == note_id) {
                let note_uid = if uid.trim().is_empty() {
                    None
                } else {
                    Some(uid.clone())
                };
                entry.push((note_id, note_uid));
            }
        }
    }
    Ok(out)
}

/// Existing `(node_id, stored_name)` attachment rows whose blob is present.
fn local_existing_attachment_names(db_path: &str) -> Result<HashSet<(i64, String)>, AppError> {
    let conn = db::open_db(db_path).map_err(|error| {
        AppError::with_detail(ErrorCode::Io, "无法读取附件数据库", error.to_string())
    })?;
    let mut stmt = conn
        .prepare(
            "SELECT a.node_id, a.path FROM attachments a \
             WHERE EXISTS ( \
               SELECT 1 FROM blobs b \
               WHERE b.hash = COALESCE(NULLIF(a.blob_hash, ''), a.hash) \
             )",
        )
        .map_err(|error| {
            AppError::with_detail(ErrorCode::Io, "无法读取附件列表", error.to_string())
        })?;
    let rows = stmt
        .query_map([], |row| {
            Ok((row.get::<_, i64>(0)?, row.get::<_, String>(1)?))
        })
        .map_err(|error| {
            AppError::with_detail(ErrorCode::Io, "无法读取附件列表", error.to_string())
        })?;
    let mut out: HashSet<(i64, String)> = HashSet::new();
    for row in rows.flatten() {
        let (node_id, path) = row;
        let name = path
            .rsplit(['/', '\\'])
            .next()
            .unwrap_or("")
            .trim()
            .to_string();
        if !name.is_empty() {
            out.insert((node_id, name));
        }
    }
    Ok(out)
}

/// One two-way attachment sync pass: upload local attachments missing or
/// changed on the server, then download server attachments referenced by live
/// local notes but missing locally.
///
/// Downloads keep the server's exact stored file name so the Markdown
/// `assets/<name>` references keep resolving. A downloaded payload must match
/// the manifest's BLAKE3 hash before anything is written.
pub(crate) fn sync_attachments(
    endpoint: &ServerEndpoint,
    bearer: &str,
    db_path: &str,
) -> Result<AttachmentSyncReport, AppError> {
    if !Path::new(db_path).exists() {
        return Ok(AttachmentSyncReport::default());
    }
    // Restore attachment rows a previous snapshot apply dropped (bytes and
    // blobs are still local) before collecting what needs to upload.
    if let Err(error) = repair_local_attachments(db_path) {
        eprintln!("attachment repair failed: {}", error.message);
    }
    let local = collect_local_attachments(db_path)?;
    let response = devices::http_request(endpoint, "GET", ATTACHMENTS_PATH, Some(bearer), None)
        .map_err(|error| devices::network_failure(endpoint, error))?;
    match response.status {
        200..=299 => {}
        401 => {
            return Err(AppError::with_detail(
                ErrorCode::InvalidQuery,
                "登录状态已失效，请重新登录",
                "http_401",
            ))
        }
        status => return Err(devices::http_error(status, &response.body)),
    }
    let manifest = parse_manifest(&response.body);
    let remote_hashes: HashMap<String, String> = manifest
        .iter()
        .map(|meta| (meta.name.clone(), meta.hash.clone()))
        .collect();
    let (uploaded, skipped, failed, failed_names) = if local.is_empty() {
        (0, 0, 0, Vec::new())
    } else {
        upload_pending(endpoint, bearer, &local, &remote_hashes)?
    };
    let mut report = AttachmentSyncReport {
        uploaded,
        skipped,
        failed,
        failed_names,
        downloaded: 0,
        downloaded_note_ids: Vec::new(),
        downloaded_note_uids: Vec::new(),
    };

    let references = local_attachment_references(db_path, &manifest)?;
    if !references.is_empty() {
        let existing = local_existing_attachment_names(db_path)?;
        let manifest_by_name: HashMap<&str, &RemoteAttachmentMeta> = manifest
            .iter()
            .map(|meta| (meta.name.as_str(), meta))
            .collect();
        let vault_root = Path::new(db_path)
            .parent()
            .and_then(Path::parent)
            .map(Path::to_path_buf);
        let conn = db::open_db(db_path).map_err(|error| {
            AppError::with_detail(ErrorCode::Io, "无法读取附件数据库", error.to_string())
        })?;
        let mut names: Vec<&String> = references.keys().collect();
        names.sort();
        for name in names {
            let Some(meta) = manifest_by_name.get(name.as_str()) else {
                continue;
            };
            let missing_refs: Vec<&(i64, Option<String>)> = references[name]
                .iter()
                .filter(|(note_id, _)| !existing.contains(&(*note_id, name.clone())))
                .collect();
            if missing_refs.is_empty() {
                continue;
            }
            let path = format!(
                "{ATTACHMENTS_PATH}/{}",
                url_encode_component(name)
            );
            let response = devices::http_request_raw(
                endpoint,
                "GET",
                &path,
                Some(bearer),
                None,
                Some("*/*"),
            )
            .map_err(|error| devices::network_failure(endpoint, error))?;
            match response.status {
                200..=299 => {}
                401 => {
                    return Err(AppError::with_detail(
                        ErrorCode::InvalidQuery,
                        "登录状态已失效，请重新登录",
                        "http_401",
                    ))
                }
                _ => {
                    report.failed += 1;
                    report.failed_names.push(name.clone());
                    continue;
                }
            }
            let actual_hash = blake3::hash(&response.body).to_hex().to_string();
            if actual_hash != meta.hash {
                report.failed += 1;
                report.failed_names.push(name.clone());
                continue;
            }
            let Some(root) = vault_root.as_deref() else {
                report.failed += 1;
                report.failed_names.push(name.clone());
                continue;
            };
            let mut imported_any = false;
            for (note_id, note_uid) in missing_refs {
                match znotes_core::attachments::import_attachment_named(
                    &conn,
                    root,
                    *note_id,
                    name,
                    meta.mime.as_deref(),
                    &response.body,
                ) {
                    Ok(_) => {
                        imported_any = true;
                        let id32 = *note_id as i32;
                        if !report.downloaded_note_ids.contains(&id32) {
                            report.downloaded_note_ids.push(id32);
                        }
                        if let Some(uid) = note_uid.as_deref() {
                            if !report.downloaded_note_uids.iter().any(|item| item == uid) {
                                report.downloaded_note_uids.push(uid.to_string());
                            }
                        }
                    }
                    Err(_) => {
                        report.failed += 1;
                        report.failed_names.push(name.clone());
                    }
                }
            }
            if imported_any {
                report.downloaded += 1;
            }
        }
    }
    Ok(report)
}

#[cfg(test)]
mod tests {
    use super::*;
    use rusqlite::Connection;
    use std::io::{Read, Write};
    use std::net::TcpListener;
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::{Duration, SystemTime, UNIX_EPOCH};

    static NEXT: AtomicU64 = AtomicU64::new(1);

    struct TempVault {
        root: PathBuf,
        db_path: PathBuf,
    }

    impl TempVault {
        fn new(tag: &str) -> Self {
            let id = NEXT.fetch_add(1, Ordering::Relaxed);
            let nanos = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0);
            let root = std::env::temp_dir().join(format!(
                "znotes-att-sync-{tag}-{}-{nanos}-{id}",
                std::process::id()
            ));
            let _ = std::fs::remove_dir_all(&root);
            std::fs::create_dir_all(root.join(".znotes")).expect("create temp vault");
            let db_path = root.join(".znotes").join("index.db");
            db::open_db(&db_path).expect("open temp db");
            Self { root, db_path }
        }

        fn db_text(&self) -> String {
            self.db_path.to_string_lossy().into_owned()
        }

        fn conn(&self) -> Connection {
            db::open_db(&self.db_path).expect("open temp db")
        }
    }

    impl Drop for TempVault {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.root);
        }
    }

    /// Returns `(note_uid, stored_name, hash)` — the importer appends a hash
    /// suffix to the stored file name (`pic-<hash8>.png`).
    fn add_note_with_attachment(
        vault: &TempVault,
        title: &str,
        name: &str,
        bytes: &[u8],
    ) -> (String, String, String) {
        let conn = vault.conn();
        let folder = znotes_core::tree::create_node(&conn, None, "folder", "默认")
            .expect("folder");
        let note = znotes_core::note::create_note(&conn, Some(folder.id), title, Some("body"))
            .expect("note");
        let imported = znotes_core::attachments::import_attachment(
            &conn,
            &vault.root,
            note.node.id,
            "notes",
            name,
            bytes,
        )
        .expect("import attachment");
        (note.node.uid, imported.filename, imported.attachment.hash)
    }

    /// Minimal HTTP/1.1 stub that records the raw request (including binary
    /// body) and answers with a canned status/body. `requests` entries are
    /// `(request_head, body_bytes)`.
    fn spawn_stub(
        responses: Vec<(u16, Vec<u8>)>,
    ) -> (
        u16,
        std::thread::JoinHandle<Vec<(String, Vec<u8>)>>,
    ) {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind stub");
        let port = listener.local_addr().expect("addr").port();
        let handle = std::thread::spawn(move || {
            let mut seen = Vec::new();
            let total = responses.len();
            for (index, (status, body)) in responses.into_iter().enumerate() {
                let Ok((mut stream, _)) = listener.accept() else {
                    break;
                };
                let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
                let mut raw = Vec::new();
                let mut buf = [0u8; 8192];
                let mut header_end = None;
                let mut content_length = 0usize;
                while let Ok(n) = stream.read(&mut buf) {
                    if n == 0 {
                        break;
                    }
                    raw.extend_from_slice(&buf[..n]);
                    if header_end.is_none() {
                        if let Some(split) = raw.windows(4).position(|w| w == b"\r\n\r\n") {
                            header_end = Some(split + 4);
                            let head = String::from_utf8_lossy(&raw[..split]);
                            content_length = head
                                .lines()
                                .find_map(|line| {
                                    let (name, value) = line.split_once(':')?;
                                    name.eq_ignore_ascii_case("content-length")
                                        .then(|| value.trim().parse::<usize>().ok())
                                        .flatten()
                                })
                                .unwrap_or(0);
                        }
                    }
                    if let Some(end) = header_end {
                        if raw.len() >= end + content_length {
                            break;
                        }
                    }
                }
                let split = raw
                    .windows(4)
                    .position(|w| w == b"\r\n\r\n")
                    .map(|idx| idx + 4)
                    .unwrap_or(raw.len());
                let head = String::from_utf8_lossy(&raw[..split]).into_owned();
                let body_bytes = raw[split..].to_vec();
                seen.push((head, body_bytes));
                let reason = if status == 200 { "OK" } else { "ERR" };
                let header = format!(
                    "HTTP/1.1 {status} {reason}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    body.len()
                );
                let _ = stream.write_all(header.as_bytes());
                let _ = stream.write_all(&body);
                if index + 1 == total {
                    break;
                }
            }
            seen
        });
        (port, handle)
    }

    fn stub_endpoint(port: u16) -> ServerEndpoint {
        let (endpoint, _) =
            devices::endpoint_of(&format!("ws://127.0.0.1:{port}")).expect("endpoint");
        endpoint
    }

    fn json_body(value: serde_json::Value) -> Vec<u8> {
        serde_json::to_vec(&value).expect("json")
    }

    #[test]
    fn fallback_interval_is_five_seconds() {
        assert_eq!(ATTACHMENT_SYNC_INTERVAL_MS, 5_000);
    }

    #[test]
    fn url_encode_component_escapes_reserved_characters() {
        assert_eq!(url_encode_component("pic-abc_1.png"), "pic-abc_1.png");
        assert_eq!(url_encode_component("报告 1.png"), "%E6%8A%A5%E5%91%8A%201.png");
        assert_eq!(url_encode_component("a?b#c"), "a%3Fb%23c");
    }

    #[test]
    fn collect_reads_blob_rows_and_skips_missing_blobs() {
        let vault = TempVault::new("collect");
        let (uid, stored_name, stored_hash) =
            add_note_with_attachment(&vault, "N", "pic.png", b"PNG-DATA");
        let attachments = collect_local_attachments(&vault.db_text()).expect("collect");
        assert_eq!(attachments.len(), 1);
        assert_eq!(attachments[0].name, stored_name);
        assert!(stored_name.starts_with("pic-") && stored_name.ends_with(".png"));
        assert_eq!(attachments[0].hash, stored_hash);
        assert_eq!(attachments[0].hash, znotes_core::attachments::content_hash(b"PNG-DATA"));
        assert_eq!(attachments[0].mime.as_deref(), Some("image/png"));
        assert_eq!(attachments[0].size, 8);
        assert_eq!(attachments[0].bytes, b"PNG-DATA");
        assert_eq!(attachments[0].note_uid.as_deref(), Some(uid.as_str()));

        // Legacy rows without a blob still upload from the cache/legacy file.
        {
            let conn = vault.conn();
            conn.execute("UPDATE attachments SET blob_hash = NULL, hash = 'legacy'", [])
                .expect("mark legacy");
            conn.execute("DELETE FROM blobs", []).expect("drop blobs");
        }
        let fallback = collect_local_attachments(&vault.db_text()).expect("collect legacy");
        assert_eq!(fallback.len(), 1);
        assert_eq!(fallback[0].name, stored_name);
        assert_eq!(fallback[0].bytes, b"PNG-DATA");
        assert_eq!(fallback[0].hash, znotes_core::attachments::content_hash(b"PNG-DATA"));

        // A trashed note's attachments are not uploaded.
        {
            let conn = vault.conn();
            let note_id: i64 = conn
                .query_row("SELECT id FROM nodes WHERE type = 'note' LIMIT 1", [], |row| row.get(0))
                .expect("note id");
            znotes_core::tree::delete_node(&conn, &vault.db_path, note_id).expect("trash");
        }
        assert!(collect_local_attachments(&vault.db_text()).expect("collect").is_empty());

        // Missing database file → empty, no error.
        assert!(collect_local_attachments("Z:/definitely/missing/index.db")
            .expect("missing db")
            .is_empty());
    }

    #[test]
    fn upload_uploads_missing_skips_known_and_dedupes_on_second_pass() {
        let vault = TempVault::new("upload");
        let (pic_uid, pic_name, pic_hash) =
            add_note_with_attachment(&vault, "图", "pic.png", b"PNG");
        let (_doc_uid, doc_name, doc_hash) =
            add_note_with_attachment(&vault, "文", "doc.pdf", b"PDF");

        // First pass: server already has the pic attachment (same hash), the
        // pdf is missing.
        let (port, handle) = spawn_stub(vec![
            (
                200,
                json_body(serde_json::json!({
                    "attachments": [{ "name": pic_name, "hash": pic_hash }]
                })),
            ),
            (
                200,
                json_body(serde_json::json!({ "ok": true, "deduplicated": false })),
            ),
        ]);
        let endpoint = stub_endpoint(port);
        let report = upload_local_attachments(&endpoint, "za1.access", &vault.db_text())
            .expect("upload pass");
        assert_eq!(report.uploaded, 1);
        assert_eq!(report.skipped, 1);
        assert_eq!(report.failed, 0);
        let seen = handle.join().expect("stub join");
        assert_eq!(seen.len(), 2);
        assert!(seen[0].0.starts_with("GET /api/vault/attachments HTTP/1.1"));
        assert!(seen[0].0.contains("Authorization: Bearer za1.access"));
        assert!(seen[1]
            .0
            .starts_with(&format!("PUT /api/vault/attachments/{doc_name}?note_uid=")));
        assert!(seen[1].0.contains("Content-Type: application/pdf"));
        assert_eq!(seen[1].1, b"PDF");

        // Second pass: server manifest now contains both hashes → no uploads.
        let (port, handle) = spawn_stub(vec![(
            200,
            json_body(serde_json::json!({
                "attachments": [
                    { "name": pic_name, "hash": pic_hash },
                    { "name": doc_name, "hash": doc_hash }
                ]
            })),
        )]);
        let endpoint = stub_endpoint(port);
        let report = upload_local_attachments(&endpoint, "za1.access", &vault.db_text())
            .expect("second pass");
        assert_eq!(report.uploaded, 0);
        assert_eq!(report.skipped, 2);
        let seen = handle.join().expect("stub join");
        assert_eq!(seen.len(), 1);
        assert!(seen[0].0.starts_with("GET /api/vault/attachments HTTP/1.1"));

        // A changed hash under the same name is re-uploaded (manifest stale).
        let (port, handle) = spawn_stub(vec![
            (
                200,
                json_body(serde_json::json!({
                    "attachments": [
                        { "name": pic_name, "hash": pic_hash },
                        { "name": doc_name, "hash": "old-hash" }
                    ]
                })),
            ),
            (
                200,
                json_body(serde_json::json!({ "ok": true })),
            ),
        ]);
        let endpoint = stub_endpoint(port);
        let report = upload_local_attachments(&endpoint, "za1.access", &vault.db_text())
            .expect("changed pass");
        assert_eq!(report.uploaded, 1);
        assert_eq!(report.skipped, 1);
        let seen = handle.join().expect("stub join");
        assert!(seen[1]
            .0
            .starts_with(&format!("PUT /api/vault/attachments/{doc_name}")));
        // Sanity: pic uid was recorded on the row metadata.
        let _ = pic_uid;
    }

    #[test]
    fn upload_reports_failed_files_and_retries_them_next_pass() {
        let vault = TempVault::new("retry");
        let (_a_uid, a_name, a_hash) =
            add_note_with_attachment(&vault, "A", "a.png", b"AAA");
        let (_b_uid, b_name, b_hash) =
            add_note_with_attachment(&vault, "B", "b.png", b"BBB");

        // First pass: the first attachment (sorted by name) fails with 500,
        // the second succeeds.
        let (port, handle) = spawn_stub(vec![
            (200, json_body(serde_json::json!({ "attachments": [] }))),
            (500, json_body(serde_json::json!({ "error": "internal" }))),
            (200, json_body(serde_json::json!({ "ok": true }))),
        ]);
        let endpoint = stub_endpoint(port);
        let report = upload_local_attachments(&endpoint, "za1.access", &vault.db_text())
            .expect("pass one");
        assert_eq!(report.uploaded, 1);
        assert_eq!(report.failed, 1);
        assert_eq!(report.failed_names, vec![a_name.clone()]);
        let _ = handle.join().expect("stub join");

        // Second pass: server has the second file, the failed one is retried
        // and succeeds.
        let (port, handle) = spawn_stub(vec![
            (
                200,
                json_body(serde_json::json!({
                    "attachments": [{ "name": b_name, "hash": b_hash }]
                })),
            ),
            (200, json_body(serde_json::json!({ "ok": true }))),
        ]);
        let endpoint = stub_endpoint(port);
        let report = upload_local_attachments(&endpoint, "za1.access", &vault.db_text())
            .expect("pass two");
        assert_eq!(report.uploaded, 1);
        assert_eq!(report.skipped, 1);
        assert_eq!(report.failed, 0);
        let seen = handle.join().expect("stub join");
        assert!(seen[1]
            .0
            .starts_with(&format!("PUT /api/vault/attachments/{a_name}")));
        assert_eq!(seen[1].1, b"AAA");
        let _ = a_hash;
    }

    #[test]
    fn upload_with_no_local_attachments_makes_no_network_request() {
        let vault = TempVault::new("empty");
        // Port 9 (discard) is almost certainly closed; returning Ok proves no
        // request was attempted.
        let endpoint = stub_endpoint(9);
        let report = upload_local_attachments(&endpoint, "za1.access", &vault.db_text())
            .expect("empty pass");
        assert_eq!(report, AttachmentUploadReport::default());
    }

    #[test]
    fn manifest_parser_ignores_malformed_rows() {
        let hashes = parse_manifest_hashes(
            br#"{"attachments":[{"name":"a.png","hash":"h1"},{"name":"b.png"},{"hash":"h2"},"x"]}"#,
        );
        assert_eq!(hashes.get("a.png").map(String::as_str), Some("h1"));
        assert_eq!(hashes.len(), 1);
        assert!(parse_manifest_hashes(b"not json").is_empty());
    }

    #[test]
    fn manifest_parser_keeps_optional_metadata_and_scanner_matches_exact_names() {
        let manifest = parse_manifest(
            br#"{"attachments":[
                {"name":"a-1.png","hash":"h1","mime":"image/png","size":12,"note_uid":"u1"},
                {"name":"b.pdf","hash":"h2"}
            ]}"#,
        );
        assert_eq!(manifest.len(), 2);
        assert_eq!(manifest[0].mime.as_deref(), Some("image/png"));
        assert_eq!(manifest[0].size, 12);
        assert_eq!(manifest[0].note_uid.as_deref(), Some("u1"));
        assert_eq!(manifest[1].mime, None);
        assert_eq!(manifest[1].note_uid, None);

        let names: HashSet<&str> = ["a-1.png", "b.pdf"].into_iter().collect();
        assert_eq!(
            scan_asset_references(
                "![x](assets/a-1.png) and [f](assets/b.pdf#znotes-w=300) but assets/a-1.png2 and myassets/b.pdf",
                &names,
            ),
            vec!["a-1.png".to_string(), "b.pdf".to_string()]
        );
        assert_eq!(
            scan_asset_references("see assets/a-1.png. assets/b.pdf/extra", &names),
            vec!["a-1.png".to_string()]
        );

        let unicode_name = "图片-1234abcd.png";
        let unicode_names: HashSet<&str> = [unicode_name].into_iter().collect();
        assert_eq!(
            scan_asset_references(
                &format!("![图](assets/{unicode_name}) 和 assets/{unicode_name}#znotes-w=300"),
                &unicode_names,
            ),
            vec![unicode_name.to_string()]
        );
        assert!(scan_asset_references(
            &format!("myassets/{unicode_name}"),
            &unicode_names,
        )
        .is_empty());
        assert!(scan_asset_references(
            &format!("assets/{unicode_name}/extra"),
            &unicode_names,
        )
        .is_empty());

        // The manifest-free extractor returns every referenced token once.
        assert_eq!(
            extract_asset_references(&format!(
                "![a](assets/a-1.png) and ![b](assets/{unicode_name}#znotes-w=300) again assets/a-1.png"
            )),
            vec!["a-1.png".to_string(), unicode_name.to_string()]
        );
        assert!(extract_asset_references("myassets/a-1.png and assets/b.pdf/extra").is_empty());
    }

    fn add_note_with_body(vault: &TempVault, title: &str, body: &str) -> (i64, String) {
        let conn = vault.conn();
        let folder = znotes_core::tree::create_node(&conn, None, "folder", "默认")
            .expect("folder");
        let note =
            znotes_core::note::create_note(&conn, Some(folder.id), title, Some(body)).expect("note");
        (note.node.id, note.node.uid)
    }

    #[test]
    fn sync_downloads_attachment_referenced_by_local_note_and_imports_exact_name() {
        let vault = TempVault::new("download");
        let name = "2c421e2feecf95fa944741385015703d-a8fa54b1.jpg";
        let bytes = b"\xFF\xD8JPEG-SYNC".to_vec();
        let hash = znotes_core::attachments::content_hash(&bytes);
        let (note_id, uid) =
            add_note_with_body(&vault, "同步笔记", &format!("![图](assets/{name})"));
        let (port, handle) = spawn_stub(vec![
            (
                200,
                json_body(serde_json::json!({
                    "attachments": [{
                        "name": name,
                        "hash": hash,
                        "mime": "image/jpeg",
                        "size": bytes.len(),
                        "note_uid": uid,
                    }]
                })),
            ),
            (200, bytes.clone()),
        ]);
        let endpoint = stub_endpoint(port);
        let report = sync_attachments(&endpoint, "za1.access", &vault.db_text())
            .expect("sync pass");
        assert_eq!(report.downloaded, 1);
        assert_eq!(report.downloaded_note_ids, vec![note_id as i32]);
        assert_eq!(report.downloaded_note_uids, vec![uid.clone()]);
        assert_eq!(report.uploaded, 0);
        assert_eq!(report.failed, 0);

        let seen = handle.join().expect("stub join");
        assert_eq!(seen.len(), 2);
        assert!(seen[0].0.starts_with("GET /api/vault/attachments HTTP/1.1"));
        assert!(seen[1]
            .0
            .starts_with(&format!("GET /api/vault/attachments/{name} HTTP/1.1")));
        assert!(seen[1].0.contains("Authorization: Bearer za1.access"));

        let conn = vault.conn();
        let (path, blob_hash, mime, size): (String, Option<String>, Option<String>, i64) = conn
            .query_row(
                "SELECT path, blob_hash, mime, size FROM attachments WHERE node_id = ?1",
                [note_id],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
            )
            .expect("attachment row");
        let expected_rel = format!(".znotes/cache/attachments/{note_id}/assets/{name}");
        assert_eq!(path, expected_rel);
        assert_eq!(blob_hash.as_deref(), Some(hash.as_str()));
        assert_eq!(mime.as_deref(), Some("image/jpeg"));
        assert_eq!(size, bytes.len() as i64);
        let blob: Option<Vec<u8>> = conn
            .query_row("SELECT data FROM blobs WHERE hash = ?1", [&hash], |row| {
                row.get(0)
            })
            .ok();
        assert_eq!(blob, Some(bytes.clone()));
        assert_eq!(
            std::fs::read(vault.root.join(&expected_rel)).expect("cache file"),
            bytes
        );
    }

    #[test]
    fn sync_skips_server_attachment_already_present_locally() {
        let vault = TempVault::new("already");
        let (_uid, stored_name, stored_hash) =
            add_note_with_attachment(&vault, "本地图", "pic.png", b"PNG-DATA");
        {
            let conn = vault.conn();
            conn.execute(
                "UPDATE blocks SET content = ?1",
                [format!("![图](assets/{stored_name})")],
            )
            .expect("update body");
        }
        let (port, handle) = spawn_stub(vec![(
            200,
            json_body(serde_json::json!({
                "attachments": [{ "name": stored_name, "hash": stored_hash }]
            })),
        )]);
        let endpoint = stub_endpoint(port);
        let report = sync_attachments(&endpoint, "za1.access", &vault.db_text())
            .expect("sync pass");
        assert_eq!(report.downloaded, 0);
        assert_eq!(report.uploaded, 0);
        assert_eq!(report.skipped, 1);
        let seen = handle.join().expect("stub join");
        assert_eq!(seen.len(), 1);
        assert!(seen[0].0.starts_with("GET /api/vault/attachments HTTP/1.1"));
    }

    #[test]
    fn sync_does_not_download_attachments_no_local_note_references() {
        let vault = TempVault::new("orphan");
        add_note_with_body(&vault, "笔记", "正文没有附件");
        let name = "orphan-deadbeef.png";
        let hash = znotes_core::attachments::content_hash(b"orphan");
        let (port, handle) = spawn_stub(vec![(
            200,
            json_body(serde_json::json!({
                "attachments": [{ "name": name, "hash": hash }]
            })),
        )]);
        let endpoint = stub_endpoint(port);
        let report = sync_attachments(&endpoint, "za1.access", &vault.db_text())
            .expect("sync pass");
        assert_eq!(report.downloaded, 0);
        assert_eq!(report.failed, 0);
        let seen = handle.join().expect("stub join");
        assert_eq!(seen.len(), 1);
        let conn = vault.conn();
        let rows: i64 = conn
            .query_row("SELECT COUNT(*) FROM attachments", [], |row| row.get(0))
            .unwrap();
        assert_eq!(rows, 0);
    }

    #[test]
    fn sync_rejects_hash_mismatch_and_continues_with_other_attachments() {
        let vault = TempVault::new("mismatch");
        let bad_name = "a-bad-11111111.png";
        let good_name = "b-good-22222222.png";
        let bad_hash = znotes_core::attachments::content_hash(b"expected-bad");
        let good_bytes = b"good-bytes".to_vec();
        let good_hash = znotes_core::attachments::content_hash(&good_bytes);
        let (bad_note, _) =
            add_note_with_body(&vault, "坏图", &format!("![x](assets/{bad_name})"));
        let (good_note, good_uid) =
            add_note_with_body(&vault, "好图", &format!("![x](assets/{good_name})"));
        let (port, handle) = spawn_stub(vec![
            (
                200,
                json_body(serde_json::json!({
                    "attachments": [
                        { "name": bad_name, "hash": bad_hash, "mime": "image/png" },
                        { "name": good_name, "hash": good_hash, "mime": "image/png" }
                    ]
                })),
            ),
            (200, b"tampered".to_vec()),
            (200, good_bytes),
        ]);
        let endpoint = stub_endpoint(port);
        let report = sync_attachments(&endpoint, "za1.access", &vault.db_text())
            .expect("sync pass");
        assert_eq!(report.downloaded, 1);
        assert_eq!(report.failed, 1);
        assert_eq!(report.failed_names, vec![bad_name.to_string()]);
        assert_eq!(report.downloaded_note_ids, vec![good_note as i32]);
        assert_eq!(report.downloaded_note_uids, vec![good_uid]);
        let seen = handle.join().expect("stub join");
        assert_eq!(seen.len(), 3);
        let conn = vault.conn();
        let bad_rows: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM attachments WHERE node_id = ?1",
                [bad_note],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(bad_rows, 0);
        assert!(!vault
            .root
            .join(format!(".znotes/cache/attachments/{bad_note}/assets/{bad_name}"))
            .exists());
        let good_rows: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM attachments WHERE node_id = ?1",
                [good_note],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(good_rows, 1);
    }

    #[test]
    fn sync_uploads_missing_and_downloads_referenced_in_one_pass() {
        let vault = TempVault::new("both");
        let (local_uid, local_name, local_hash) =
            add_note_with_attachment(&vault, "本地", "pic.png", b"LOCAL-PNG");
        let remote_name = "remote-33333333.jpg";
        let remote_bytes = b"REMOTE-JPG".to_vec();
        let remote_hash = znotes_core::attachments::content_hash(&remote_bytes);
        let (remote_note, remote_uid) =
            add_note_with_body(&vault, "远端", &format!("![r](assets/{remote_name})"));
        let (port, handle) = spawn_stub(vec![
            (
                200,
                json_body(serde_json::json!({
                    "attachments": [
                        { "name": remote_name, "hash": remote_hash, "mime": "image/jpeg" }
                    ]
                })),
            ),
            (200, json_body(serde_json::json!({ "ok": true }))),
            (200, remote_bytes),
        ]);
        let endpoint = stub_endpoint(port);
        let report = sync_attachments(&endpoint, "za1.access", &vault.db_text())
            .expect("sync pass");
        assert_eq!(report.uploaded, 1);
        assert_eq!(report.downloaded, 1);
        assert_eq!(report.failed, 0);
        assert_eq!(report.downloaded_note_ids, vec![remote_note as i32]);
        assert_eq!(report.downloaded_note_uids, vec![remote_uid]);
        let seen = handle.join().expect("stub join");
        assert_eq!(seen.len(), 3);
        assert!(seen[0].0.starts_with("GET /api/vault/attachments HTTP/1.1"));
        assert!(seen[1]
            .0
            .starts_with(&format!("PUT /api/vault/attachments/{local_name}")));
        assert_eq!(seen[1].1, b"LOCAL-PNG");
        assert!(seen[2]
            .0
            .starts_with(&format!("GET /api/vault/attachments/{remote_name} HTTP/1.1")));
        let _ = (local_uid, local_hash);
    }

    #[test]
    fn repair_restores_missing_rows_from_stale_cache_and_legacy_files() {
        let vault = TempVault::new("repair");
        let name = "墙体样条线轮廓-5d438219.png";
        let bytes = b"PNG-WALL".to_vec();
        let hash = znotes_core::attachments::content_hash(&bytes);
        let (note_id, _uid) =
            add_note_with_body(&vault, "带图", &format!("![图](assets/{name})"));
        // Simulate an older database: bytes only in another note's cache dir
        // (the note id changed after a snapshot apply) and no row / blob.
        let stale_dir = vault.root.join(".znotes/cache/attachments/132/assets");
        std::fs::create_dir_all(&stale_dir).expect("stale cache dir");
        std::fs::write(stale_dir.join(name), &bytes).expect("stale cache file");

        let report = repair_local_attachments(&vault.db_text()).expect("repair");
        assert_eq!(report.repaired, 1);
        assert_eq!(report.skipped, 0);
        assert_eq!(report.missing, 0);

        let conn = vault.conn();
        let rows = db::attachments_for_node(&conn, note_id).expect("rows");
        assert_eq!(rows.len(), 1);
        assert_eq!(znotes_core::attachments::basename(&rows[0].path), name);
        assert_eq!(rows[0].blob_hash.as_deref(), Some(hash.as_str()));
        assert_eq!(rows[0].mime.as_deref(), Some("image/png"));
        assert_eq!(rows[0].size, bytes.len() as i64);
        let cache = vault
            .root
            .join(format!(".znotes/cache/attachments/{note_id}/assets/{name}"));
        assert_eq!(std::fs::read(cache).expect("cache file"), bytes);
        assert!(db::blob_exists(&conn, &hash).unwrap());

        // A second pass skips the healthy row and never duplicates it.
        let again = repair_local_attachments(&vault.db_text()).expect("second repair");
        assert_eq!(
            again,
            AttachmentRepairReport {
                repaired: 0,
                skipped: 1,
                missing: 0,
                missing_names: Vec::new(),
            }
        );
        assert_eq!(db::attachments_for_node(&conn, note_id).expect("rows").len(), 1);

        // Row present but its blob is gone (legacy row, blobs table empty):
        // the blob, cache file and row are restored in place, not duplicated.
        conn.execute(
            "UPDATE attachments SET blob_hash = NULL, hash = 'legacy'",
            [],
        )
        .expect("mark legacy");
        conn.execute("DELETE FROM blobs", []).expect("drop blobs");
        assert!(!db::blob_exists(&conn, &hash).unwrap());
        let restored = repair_local_attachments(&vault.db_text()).expect("restore blob");
        assert_eq!(restored.repaired, 1);
        assert_eq!(restored.skipped, 0);
        assert!(db::blob_exists(&conn, &hash).unwrap());
        assert_eq!(db::attachments_for_node(&conn, note_id).expect("rows").len(), 1);

        // Missing database file → empty report, no error.
        let absent = repair_local_attachments("Z:/definitely/missing/index.db")
            .expect("missing db");
        assert_eq!(absent, AttachmentRepairReport::default());
    }

    #[test]
    fn repair_reports_missing_bytes_and_falls_back_to_vault_root_assets() {
        let vault = TempVault::new("repair-missing");
        let missing_name = "missing-00000000.png";
        let (note_id, _uid) =
            add_note_with_body(&vault, "缺图", &format!("![图](assets/{missing_name})"));
        let report = repair_local_attachments(&vault.db_text()).expect("repair missing");
        assert_eq!(report.repaired, 0);
        assert_eq!(report.skipped, 0);
        assert_eq!(report.missing, 1);
        assert_eq!(report.missing_names, vec![missing_name.to_string()]);
        assert!(db::attachments_for_node(&vault.conn(), note_id)
            .unwrap()
            .is_empty());

        // A file under the vault-root assets/ directory is picked up too.
        let root_name = "root-11111111.png";
        let bytes = b"ROOT-PNG".to_vec();
        let (root_note, _uid) =
            add_note_with_body(&vault, "根图", &format!("![图](assets/{root_name})"));
        let assets = vault.root.join("assets");
        std::fs::create_dir_all(&assets).expect("assets dir");
        std::fs::write(assets.join(root_name), &bytes).expect("root asset");
        let report = repair_local_attachments(&vault.db_text()).expect("repair root");
        assert_eq!(report.repaired, 1);
        assert_eq!(report.missing, 1);
        assert_eq!(report.missing_names, vec![missing_name.to_string()]);
        let rows = db::attachments_for_node(&vault.conn(), root_note).unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(
            znotes_core::attachments::basename(&rows[0].path),
            root_name
        );
        let cache = vault
            .root
            .join(format!(".znotes/cache/attachments/{root_note}/assets/{root_name}"));
        assert_eq!(std::fs::read(cache).expect("cache file"), bytes);
    }

    #[test]
    fn sync_repairs_dropped_attachment_rows_and_uploads_them() {
        let vault = TempVault::new("repair-upload");
        let name = "墙体样条线轮廓-5d438219.png";
        let bytes = b"PNG-REPAIR".to_vec();
        let hash = znotes_core::attachments::content_hash(&bytes);
        let (note_id, uid) =
            add_note_with_body(&vault, "恢复", &format!("![图](assets/{name})"));
        // Bytes survive in another note's cache dir; row/blob are gone.
        let stale_dir = vault.root.join(".znotes/cache/attachments/132/assets");
        std::fs::create_dir_all(&stale_dir).expect("stale cache dir");
        std::fs::write(stale_dir.join(name), &bytes).expect("stale cache file");

        let (port, handle) = spawn_stub(vec![
            (200, json_body(serde_json::json!({ "attachments": [] }))),
            (
                200,
                json_body(serde_json::json!({ "ok": true, "deduplicated": false })),
            ),
        ]);
        let endpoint = stub_endpoint(port);
        let report = sync_attachments(&endpoint, "za1.access", &vault.db_text())
            .expect("sync pass");
        assert_eq!(report.uploaded, 1);
        assert_eq!(report.failed, 0);
        let seen = handle.join().expect("stub join");
        assert_eq!(seen.len(), 2);
        assert!(seen[0].0.starts_with("GET /api/vault/attachments HTTP/1.1"));
        assert!(seen[1].0.starts_with(&format!(
            "PUT /api/vault/attachments/{}",
            url_encode_component(name)
        )));
        assert!(seen[1].0.contains(&format!("note_uid={uid}")));
        assert_eq!(seen[1].1, bytes);

        let rows = db::attachments_for_node(&vault.conn(), note_id).unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(znotes_core::attachments::basename(&rows[0].path), name);
        assert_eq!(rows[0].blob_hash.as_deref(), Some(hash.as_str()));
    }

    #[test]
    fn sync_reports_auth_failure_on_401() {
        let vault = TempVault::new("unauth");
        add_note_with_body(&vault, "x", "y");
        let (port, handle) = spawn_stub(vec![(401, json_body(serde_json::json!({
            "error": "unauthorized",
            "message": "unauthorized"
        })))]);
        let endpoint = stub_endpoint(port);
        let err = sync_attachments(&endpoint, "za1.access", &vault.db_text())
            .expect_err("401 must fail");
        assert_eq!(err.message, "登录状态已失效，请重新登录");
        assert_eq!(err.detail.as_deref(), Some("http_401"));
        let _ = handle.join().expect("stub join");
    }
}
