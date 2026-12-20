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
use std::path::Path;

use super::devices;
use super::{AppError, ErrorCode};
use znotes_core::db;
use znotes_core::transport::ServerEndpoint;

/// How often the live worker re-checks for attachments missing on the server.
pub(crate) const ATTACHMENT_SYNC_INTERVAL_MS: u64 = 15_000;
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

/// Parse the server manifest reply (`{ "attachments": [{ "name", "hash" }] }`).
pub(crate) fn parse_manifest_hashes(body: &[u8]) -> HashMap<String, String> {
    let mut out = HashMap::new();
    let Ok(value) = serde_json::from_slice::<serde_json::Value>(body) else {
        return out;
    };
    let Some(rows) = value.get("attachments").and_then(|v| v.as_array()) else {
        return out;
    };
    for row in rows {
        let name = row.get("name").and_then(|v| v.as_str());
        let hash = row.get("hash").and_then(|v| v.as_str());
        if let (Some(name), Some(hash)) = (name, hash) {
            out.insert(name.to_string(), hash.to_string());
        }
    }
    out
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

/// Fetch the account manifest, then upload every local attachment the server
/// does not already have with the same BLAKE3 hash.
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
    let pending = pending_attachments(&local, &remote_hashes);
    let mut report = AttachmentUploadReport {
        skipped: local.len() - pending.len(),
        ..AttachmentUploadReport::default()
    };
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
            200..=299 => report.uploaded += 1,
            401 => {
                return Err(AppError::with_detail(
                    ErrorCode::InvalidQuery,
                    "登录状态已失效，请重新登录",
                    "http_401",
                ))
            }
            _ => {
                report.failed += 1;
                report.failed_names.push(attachment.name.clone());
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
}
