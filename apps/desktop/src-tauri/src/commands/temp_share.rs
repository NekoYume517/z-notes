//! Local bookkeeping for unauthenticated temporary single-note shares.
//!
//! When a signed-out (or offline) user shares one note through the server's
//! anonymous temporary-share endpoint, the server returns a one-time owner
//! token for that temporary document. The desktop keeps the mapping (server
//! address, temporary doc id, share link, owner token, expiry) in
//! `<vault>/.znotes/temp-shares.json` — never inside the note body, the index
//! database, exports or Markdown. The frontend reads/writes it through these
//! commands; revoking or expiry removes the entry again.
//!
//! The network calls themselves live in the shared frontend HTTP client
//! (`features/share/tempShare.ts`), exactly like the existing account share
//! client (`features/share/shareApi.ts`).

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use specta::Type;

use super::{AppError, ErrorCode};

/// File name under `<vault>/.znotes/`.
const MAPPING_FILE: &str = "temp-shares.json";
/// On-disk format version.
const FORMAT_VERSION: u32 = 1;

/// One active temporary share owned by a local note.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Type)]
pub struct TempShareMappingDto {
    /// Local note id this temporary share belongs to.
    pub note_id: i32,
    /// Server address the temporary document lives on (`ws(s)://…` or `http(s)://…`).
    pub server_url: String,
    /// Temporary document id (`temp-<hex>`).
    pub doc_id: String,
    /// Public share id of the link row.
    pub share_id: String,
    /// One-time owner credential (`zt1.…`). Secret: never put it in the note.
    pub owner_token: String,
    /// Full share link handed to recipients.
    pub share_url: String,
    /// `read` or `write`.
    pub permission: String,
    /// Note title captured when the share was created.
    pub title: String,
    /// Unix seconds.
    pub created_at: f64,
    /// Unix seconds; the server purges the temporary document at/after this.
    pub expires_at: f64,
}

#[derive(Debug, Default, Serialize, Deserialize)]
struct MappingFile {
    #[serde(default)]
    version: u32,
    #[serde(default)]
    shares: Vec<TempShareMappingDto>,
}

fn mapping_path(db_path: &str) -> PathBuf {
    znotes_core::recovery::vault_root_for_db(db_path)
        .join(".znotes")
        .join(MAPPING_FILE)
}

fn io_error(action: &str, error: impl std::fmt::Display) -> AppError {
    AppError::with_detail(ErrorCode::Io, format!("无法{action}临时分享记录"), error.to_string())
}

fn load(path: &Path) -> Result<Vec<TempShareMappingDto>, AppError> {
    match std::fs::read_to_string(path) {
        Ok(text) => {
            let file: MappingFile = serde_json::from_str(&text)
                .map_err(|error| AppError::with_detail(ErrorCode::Io, "临时分享记录已损坏", error.to_string()))?;
            Ok(file.shares)
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(Vec::new()),
        Err(error) => Err(io_error("读取", error)),
    }
}

fn store(path: &Path, shares: &[TempShareMappingDto]) -> Result<(), AppError> {
    if shares.is_empty() {
        // Nothing left to remember: remove the file instead of leaving an
        // empty residue behind.
        match std::fs::remove_file(path) {
            Ok(()) => return Ok(()),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
            Err(error) => return Err(io_error("清理", error)),
        }
    }
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|error| io_error("保存", error))?;
    }
    let file = MappingFile {
        version: FORMAT_VERSION,
        shares: shares.to_vec(),
    };
    let json = serde_json::to_string_pretty(&file)
        .map_err(|error| AppError::with_detail(ErrorCode::Io, "无法保存临时分享记录", error.to_string()))?;
    let tmp = path.with_extension("json.tmp");
    std::fs::write(&tmp, json).map_err(|error| io_error("保存", error))?;
    if std::fs::rename(&tmp, path).is_err() {
        // Windows rename over an existing file can fail; fall back to replace.
        let _ = std::fs::remove_file(path);
        std::fs::rename(&tmp, path).map_err(|error| io_error("保存", error))?;
    }
    Ok(())
}

fn validate(mapping: &TempShareMappingDto) -> Result<(), AppError> {
    if mapping.note_id <= 0 {
        return Err(AppError::new(ErrorCode::InvalidQuery, "笔记编号无效"));
    }
    if !mapping.doc_id.starts_with("temp-")
        || mapping.doc_id.len() > 128
        || !mapping
            .doc_id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b':'))
    {
        return Err(AppError::new(ErrorCode::InvalidQuery, "临时分享文档编号无效"));
    }
    if mapping.owner_token.trim().is_empty() {
        return Err(AppError::new(ErrorCode::InvalidQuery, "临时分享凭证不能为空"));
    }
    if mapping.share_url.trim().is_empty() || mapping.server_url.trim().is_empty() {
        return Err(AppError::new(ErrorCode::InvalidQuery, "临时分享地址不能为空"));
    }
    Ok(())
}

/// List all temporary-share mappings stored for the vault behind `db_path`.
#[tauri::command]
pub fn temp_share_list(db_path: String) -> Result<Vec<TempShareMappingDto>, AppError> {
    load(&mapping_path(&db_path))
}

/// Insert or replace the mapping for one local note.
#[tauri::command]
pub fn temp_share_save(
    db_path: String,
    mapping: TempShareMappingDto,
) -> Result<Vec<TempShareMappingDto>, AppError> {
    validate(&mapping)?;
    let path = mapping_path(&db_path);
    let mut shares = load(&path)?;
    shares.retain(|item| item.note_id != mapping.note_id && item.doc_id != mapping.doc_id);
    shares.push(mapping);
    store(&path, &shares)?;
    Ok(shares)
}

/// Remove the mapping for one local note (after revoke / expiry / deletion).
#[tauri::command]
pub fn temp_share_remove(db_path: String, note_id: i32) -> Result<Vec<TempShareMappingDto>, AppError> {
    let path = mapping_path(&db_path);
    let mut shares = load(&path)?;
    shares.retain(|item| item.note_id != note_id);
    store(&path, &shares)?;
    Ok(shares)
}

/// Drop mappings whose expiry is at or before `now` (Unix seconds).
#[tauri::command]
pub fn temp_share_prune_expired(
    db_path: String,
    now: f64,
) -> Result<Vec<TempShareMappingDto>, AppError> {
    let path = mapping_path(&db_path);
    let shares = load(&path)?;
    let now = now as i64;
    let kept: Vec<TempShareMappingDto> = shares.into_iter().filter(|item| item.expires_at > now as f64).collect();
    store(&path, &kept)?;
    Ok(kept)
}

#[cfg(test)]
mod tests {
    use super::*;

    struct TempVault(std::path::PathBuf);
    impl TempVault {
        fn new() -> Self {
            static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);
            let id = NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            let root = std::env::temp_dir().join(format!(
                "znotes-temp-share-test-{}-{id}",
                std::process::id()
            ));
            let _ = std::fs::remove_dir_all(&root);
            std::fs::create_dir_all(&root).unwrap();
            Self(root)
        }
        fn path(&self) -> &std::path::Path {
            &self.0
        }
    }
    impl Drop for TempVault {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn vault() -> (TempVault, String) {
        let dir = TempVault::new();
        let db = dir.path().join(".znotes").join("index.db");
        (dir, db.to_string_lossy().to_string())
    }

    fn sample(note_id: i32, doc_id: &str, expires_at: i64) -> TempShareMappingDto {
        TempShareMappingDto {
            note_id,
            server_url: "ws://127.0.0.1:8787".into(),
            doc_id: doc_id.into(),
            share_id: "0123456789abcdef0123456789abcdef".into(),
            owner_token: "zt1.secret-owner-token".into(),
            share_url: "http://127.0.0.1:8787/share?token=zs1.x.y".into(),
            permission: "write".into(),
            title: "临时笔记".into(),
            created_at: 100.0,
            expires_at: expires_at as f64,
        }
    }

    #[test]
    fn save_list_remove_roundtrip_and_cleanup_file() {
        let (_dir, db) = vault();
        assert!(temp_share_list(db.clone()).unwrap().is_empty());

        let saved = temp_share_save(db.clone(), sample(7, "temp-aaaa", 1000)).unwrap();
        assert_eq!(saved.len(), 1);
        let path = mapping_path(&db);
        assert!(path.exists());
        assert!(path.ends_with(".znotes/temp-shares.json") || path.ends_with(".znotes\\temp-shares.json"));

        // Saving again for the same note replaces the previous mapping.
        let saved = temp_share_save(db.clone(), sample(7, "temp-bbbb", 2000)).unwrap();
        assert_eq!(saved.len(), 1);
        assert_eq!(saved[0].doc_id, "temp-bbbb");
        assert_eq!(temp_share_list(db.clone()).unwrap()[0].doc_id, "temp-bbbb");

        // Removing the last mapping deletes the file (no local residue).
        let after = temp_share_remove(db.clone(), 7).unwrap();
        assert!(after.is_empty());
        assert!(!mapping_path(&db).exists());
        assert!(temp_share_list(db).unwrap().is_empty());
    }

    #[test]
    fn prune_drops_only_expired_mappings() {
        let (_dir, db) = vault();
        temp_share_save(db.clone(), sample(1, "temp-one", 500)).unwrap();
        temp_share_save(db.clone(), sample(2, "temp-two", 1500)).unwrap();
        let kept = temp_share_prune_expired(db.clone(), 1000.0).unwrap();
        assert_eq!(kept.len(), 1);
        assert_eq!(kept[0].note_id, 2);
        assert_eq!(temp_share_list(db).unwrap().len(), 1);
    }

    #[test]
    fn invalid_mapping_is_rejected_and_corrupt_file_reports_error() {
        let (_dir, db) = vault();
        let mut bad = sample(1, "note-1", 1000);
        assert!(temp_share_save(db.clone(), bad.clone()).is_err());
        bad = sample(0, "temp-aaaa", 1000);
        assert!(temp_share_save(db.clone(), bad.clone()).is_err());
        bad = sample(1, "temp-aaaa", 1000);
        bad.owner_token = "  ".into();
        assert!(temp_share_save(db.clone(), bad).is_err());

        let path = mapping_path(&db);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(&path, "{not json").unwrap();
        let error = temp_share_list(db).unwrap_err();
        assert_eq!(error.code, ErrorCode::Io);
    }
}
