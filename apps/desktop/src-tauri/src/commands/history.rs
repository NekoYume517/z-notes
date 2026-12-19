//! Account-level note history, block attribution and rollback.
//!
//! The server keeps a versioned snapshot of every note in an account's vault
//! and records which author last touched each content block. These commands are
//! thin authenticated HTTP wrappers around those endpoints:
//!
//! * `GET /api/vault/notes/{note_uid}/history`
//! * `GET /api/vault/notes/{note_uid}/versions/{version_id}`
//! * `POST /api/vault/notes/{note_uid}/rollback`
//!
//! Every DTO mirrors the server JSON exactly so the same frontend code runs in
//! the desktop and browser builds.

use serde::{Deserialize, Serialize};
use specta::Type;
use tauri::State;

use super::devices::{
    self, http_request, network_failure, parse_json, ready_account_for, HttpResponse,
};
use super::{AppError, ErrorCode};
use crate::state::{AppState, VaultPaths};

/* -------------------------------------------------------------------------- */
/* DTOs                                                                        */
/* -------------------------------------------------------------------------- */

/// One saved version of a note, newest first.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Type)]
pub struct NoteVersionSummaryDto {
    pub id: String,
    pub created_at: String,
    pub author: String,
    pub device: String,
    pub chars: u32,
    pub preview: String,
    pub current: bool,
}

/// Which author last wrote one block of the note.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Type)]
pub struct BlockAttributionDto {
    pub hash: String,
    pub preview: String,
    pub author: String,
    pub device: String,
    pub updated_at: String,
}

/// History list plus per-block attribution for one note.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Type)]
pub struct NoteHistoryDto {
    #[serde(default)]
    pub versions: Vec<NoteVersionSummaryDto>,
    #[serde(default)]
    pub attribution: Vec<BlockAttributionDto>,
}

/// Full body of one saved version.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Type)]
pub struct NoteVersionDetailDto {
    pub id: String,
    pub created_at: String,
    pub author: String,
    pub device: String,
    pub markdown: String,
}

/// Result of restoring a saved version as the note's current content.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Type)]
pub struct NoteHistoryRollbackDto {
    #[specta(type = f64)]
    pub version: i64,
    pub updated_at: String,
    pub markdown: String,
    pub title: String,
}

/* -------------------------------------------------------------------------- */
/* Validation                                                                  */
/* -------------------------------------------------------------------------- */

/// Path segments may only contain plain identifier characters.
fn is_safe_segment(value: &str) -> bool {
    !value.is_empty()
        && value != "."
        && value != ".."
        && value
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '.' | '_' | '-'))
}

fn validate_note_uid(note_uid: &str) -> Result<String, AppError> {
    let trimmed = note_uid.trim();
    if trimmed.is_empty() {
        return Err(AppError::new(ErrorCode::InvalidQuery, "缺少笔记标识"));
    }
    if !is_safe_segment(trimmed) {
        return Err(AppError::new(ErrorCode::InvalidQuery, "笔记标识不正确"));
    }
    Ok(trimmed.to_string())
}

fn validate_version_id(version_id: &str) -> Result<String, AppError> {
    let trimmed = version_id.trim();
    if trimmed.is_empty() || !is_safe_segment(trimmed) {
        return Err(AppError::new(ErrorCode::InvalidQuery, "版本标识不正确"));
    }
    Ok(trimmed.to_string())
}

/* -------------------------------------------------------------------------- */
/* HTTP helpers                                                                */
/* -------------------------------------------------------------------------- */

#[derive(Deserialize)]
struct ServerErrorBody {
    error: Option<String>,
    message: Option<String>,
}

/// Map a non-2xx history response to an [`AppError`].
///
/// A 401 keeps the shared `http_401` detail marker so
/// [`devices::clear_session_if_rejected`] can drop the stale session. Other
/// statuses prefer the server's own (Chinese) `message` over a generic text.
fn history_error(status: u16, body: &[u8]) -> AppError {
    if status == 401 {
        return AppError::with_detail(
            ErrorCode::InvalidQuery,
            "登录状态已失效，请重新登录",
            "http_401",
        );
    }
    let parsed = serde_json::from_slice::<ServerErrorBody>(body).ok();
    let code = parsed
        .as_ref()
        .and_then(|body| body.error.clone())
        .filter(|value| !value.trim().is_empty());
    let message = parsed
        .as_ref()
        .and_then(|body| body.message.clone())
        .filter(|value| !value.trim().is_empty());
    match status {
        404 => AppError::with_detail(
            ErrorCode::NotFound,
            message.unwrap_or_else(|| "这条笔记不存在".to_string()),
            code.unwrap_or_else(|| "not_found".to_string()),
        ),
        403 => AppError::with_detail(
            ErrorCode::InvalidQuery,
            message.unwrap_or_else(|| "服务器拒绝了这次操作".to_string()),
            code.unwrap_or_else(|| "forbidden".to_string()),
        ),
        409 => AppError::with_detail(
            ErrorCode::Conflict,
            message.unwrap_or_else(|| "服务器状态已经变化，请刷新后重试".to_string()),
            code.unwrap_or_else(|| format!("http_{status}")),
        ),
        429 => AppError::with_detail(
            ErrorCode::Io,
            message.unwrap_or_else(|| "服务器请求过于频繁，请稍后重试".to_string()),
            format!("http_429:{}", code.unwrap_or_default()),
        ),
        500..=599 => AppError::with_detail(
            ErrorCode::Internal,
            message.unwrap_or_else(|| "服务器暂时不可用，请稍后重试".to_string()),
            format!("http_{status}"),
        ),
        400..=499 => AppError::with_detail(
            ErrorCode::InvalidQuery,
            message.unwrap_or_else(|| format!("服务器返回 HTTP {status}")),
            format!("http_{status}"),
        ),
        _ => AppError::with_detail(
            ErrorCode::Internal,
            message.unwrap_or_else(|| format!("服务器返回 HTTP {status}")),
            format!("http_{status}"),
        ),
    }
}

/// Perform one authenticated JSON request; network failures map to the shared
/// user-readable connection error and non-2xx statuses through
/// [`history_error`].
fn api_request(
    endpoint: &znotes_core::transport::ServerEndpoint,
    method: &str,
    path: &str,
    bearer: &str,
    body: Option<&serde_json::Value>,
) -> Result<HttpResponse, AppError> {
    let response = http_request(endpoint, method, path, Some(bearer), body)
        .map_err(|error| network_failure(endpoint, error))?;
    match response.status {
        200..=299 => Ok(response),
        status => Err(history_error(status, &response.body)),
    }
}

fn request_history_list(
    endpoint: &znotes_core::transport::ServerEndpoint,
    bearer: &str,
    note_uid: &str,
) -> Result<NoteHistoryDto, AppError> {
    let path = format!("/api/vault/notes/{note_uid}/history");
    let response = api_request(endpoint, "GET", &path, bearer, None)?;
    parse_json(&response)
}

fn request_history_read(
    endpoint: &znotes_core::transport::ServerEndpoint,
    bearer: &str,
    note_uid: &str,
    version_id: &str,
) -> Result<NoteVersionDetailDto, AppError> {
    let path = format!("/api/vault/notes/{note_uid}/versions/{version_id}");
    let response = api_request(endpoint, "GET", &path, bearer, None)?;
    parse_json(&response)
}

fn request_history_rollback(
    endpoint: &znotes_core::transport::ServerEndpoint,
    bearer: &str,
    note_uid: &str,
    version_id: &str,
) -> Result<NoteHistoryRollbackDto, AppError> {
    let path = format!("/api/vault/notes/{note_uid}/rollback");
    let body = serde_json::json!({ "version_id": version_id });
    let response = api_request(endpoint, "POST", &path, bearer, Some(&body))?;
    parse_json(&response)
}

fn vault_paths_of(state: &AppState) -> Result<VaultPaths, AppError> {
    state
        .vault()
        .ok_or_else(|| AppError::new(ErrorCode::InvalidQuery, "尚未打开笔记库"))
}

/* -------------------------------------------------------------------------- */
/* Commands                                                                    */
/* -------------------------------------------------------------------------- */

/// List a note's saved versions and per-block attribution.
#[tauri::command]
pub async fn note_history_list(
    state: State<'_, AppState>,
    note_uid: String,
) -> Result<NoteHistoryDto, AppError> {
    let note = validate_note_uid(&note_uid)?;
    let vault = vault_paths_of(state.inner())?;
    tauri::async_runtime::spawn_blocking(move || -> Result<NoteHistoryDto, AppError> {
        let (_account, endpoint, bearer) = ready_account_for(&vault, None, "读取历史版本")?;
        let result = request_history_list(&endpoint, &bearer, &note);
        if let Err(error) = &result {
            devices::clear_session_if_rejected(&vault, error);
        }
        result
    })
    .await
    .map_err(|error| {
        AppError::with_detail(ErrorCode::Internal, "读取历史版本失败", error.to_string())
    })?
}

/// Read the full Markdown body of one saved version.
#[tauri::command]
pub async fn note_history_read(
    state: State<'_, AppState>,
    note_uid: String,
    version_id: String,
) -> Result<NoteVersionDetailDto, AppError> {
    let note = validate_note_uid(&note_uid)?;
    let version = validate_version_id(&version_id)?;
    let vault = vault_paths_of(state.inner())?;
    tauri::async_runtime::spawn_blocking(move || -> Result<NoteVersionDetailDto, AppError> {
        let (_account, endpoint, bearer) = ready_account_for(&vault, None, "读取历史版本")?;
        let result = request_history_read(&endpoint, &bearer, &note, &version);
        if let Err(error) = &result {
            devices::clear_session_if_rejected(&vault, error);
        }
        result
    })
    .await
    .map_err(|error| {
        AppError::with_detail(ErrorCode::Internal, "读取历史版本失败", error.to_string())
    })?
}

/// Restore a saved version as the note's current content.
#[tauri::command]
pub async fn note_history_rollback(
    state: State<'_, AppState>,
    note_uid: String,
    version_id: String,
) -> Result<NoteHistoryRollbackDto, AppError> {
    let note = validate_note_uid(&note_uid)?;
    let version = validate_version_id(&version_id)?;
    let vault = vault_paths_of(state.inner())?;
    tauri::async_runtime::spawn_blocking(move || -> Result<NoteHistoryRollbackDto, AppError> {
        let (_account, endpoint, bearer) = ready_account_for(&vault, None, "恢复历史版本")?;
        let result = request_history_rollback(&endpoint, &bearer, &note, &version);
        if let Err(error) = &result {
            devices::clear_session_if_rejected(&vault, error);
        }
        result
    })
    .await
    .map_err(|error| {
        AppError::with_detail(ErrorCode::Internal, "恢复历史版本失败", error.to_string())
    })?
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};
    use std::net::TcpListener;

    fn stub_endpoint(port: u16) -> znotes_core::transport::ServerEndpoint {
        let (endpoint, _) =
            devices::endpoint_of(&format!("ws://127.0.0.1:{port}")).expect("endpoint");
        endpoint
    }

    /// Minimal HTTP/1.1 stub that answers one request per connection.
    fn spawn_stub(
        responses: Vec<(u16, serde_json::Value)>,
    ) -> (u16, std::thread::JoinHandle<Vec<String>>) {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind stub");
        let port = listener.local_addr().expect("addr").port();
        let handle = std::thread::spawn(move || {
            let mut seen = Vec::new();
            let total = responses.len();
            for (index, (status, body)) in responses.into_iter().enumerate() {
                let Ok((mut stream, _)) = listener.accept() else {
                    break;
                };
                let mut raw = Vec::new();
                let mut buf = [0u8; 4096];
                while let Ok(n) = stream.read(&mut buf) {
                    if n == 0 {
                        break;
                    }
                    raw.extend_from_slice(&buf[..n]);
                    if let Some(split) = raw.windows(4).position(|w| w == b"\r\n\r\n") {
                        let head = String::from_utf8_lossy(&raw[..split]).to_string();
                        let length = head
                            .lines()
                            .find_map(|line| {
                                let (name, value) = line.split_once(':')?;
                                name.eq_ignore_ascii_case("content-length")
                                    .then(|| value.trim().parse::<usize>().ok())
                                    .flatten()
                            })
                            .unwrap_or(0);
                        if raw.len() >= split + 4 + length {
                            break;
                        }
                    }
                }
                seen.push(String::from_utf8_lossy(&raw).into_owned());
                let text = body.to_string();
                let response = format!(
                    "HTTP/1.1 {status} OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{text}",
                    text.len()
                );
                let _ = stream.write_all(response.as_bytes());
                if index + 1 == total {
                    break;
                }
            }
            seen
        });
        (port, handle)
    }

    #[test]
    fn identifiers_are_validated_before_hitting_the_network() {
        assert_eq!(validate_note_uid("  note-abc_1.2  ").unwrap(), "note-abc_1.2");
        assert_eq!(validate_version_id("v-2026.01_a").unwrap(), "v-2026.01_a");

        assert_eq!(validate_note_uid("").unwrap_err().message, "缺少笔记标识");
        assert_eq!(validate_note_uid("   ").unwrap_err().message, "缺少笔记标识");
        for bad in ["../x", "a/b", "a b", "a?b", "..", ".", "版本"] {
            let error = validate_note_uid(bad).unwrap_err();
            assert_eq!(error.code, ErrorCode::InvalidQuery, "note_uid {bad}");
            assert_eq!(error.message, "笔记标识不正确");
        }
        for bad in ["", "  ", "../x", "a/b", "a%20b", "..", "a\nb", "版本"] {
            let error = validate_version_id(bad).unwrap_err();
            assert_eq!(error.code, ErrorCode::InvalidQuery, "version_id {bad:?}");
            assert_eq!(error.message, "版本标识不正确");
        }
    }

    #[test]
    fn dtos_deserialize_server_json_and_round_trip() {
        let history_json = serde_json::json!({
            "versions": [{
                "id": "v2",
                "created_at": "2026-12-20T01:02:03.000Z",
                "author": "u@example.com",
                "device": "办公室电脑",
                "chars": 128,
                "preview": "第一段开头…",
                "current": true
            }, {
                "id": "v1",
                "created_at": "2026-12-19T08:00:00.000Z",
                "author": "u@example.com",
                "device": "笔记本",
                "chars": 64,
                "preview": "更早的版本",
                "current": false
            }],
            "attribution": [{
                "hash": "abc123",
                "preview": "第一段",
                "author": "u@example.com",
                "device": "办公室电脑",
                "updated_at": "2026-12-20T01:02:03.000Z"
            }]
        });
        let history: NoteHistoryDto = serde_json::from_value(history_json).expect("history");
        assert_eq!(history.versions.len(), 2);
        assert_eq!(history.versions[0].id, "v2");
        assert_eq!(history.versions[0].chars, 128);
        assert!(history.versions[0].current);
        assert!(!history.versions[1].current);
        assert_eq!(history.attribution[0].hash, "abc123");
        let round = serde_json::to_value(&history).expect("serialize");
        assert_eq!(round["versions"][0]["created_at"], "2026-12-20T01:02:03.000Z");
        assert_eq!(round["attribution"][0]["updated_at"], "2026-12-20T01:02:03.000Z");

        let detail: NoteVersionDetailDto = serde_json::from_value(serde_json::json!({
            "id": "v1",
            "created_at": "2026-12-19T08:00:00.000Z",
            "author": "u@example.com",
            "device": "笔记本",
            "markdown": "# 标题\n\n正文"
        }))
        .expect("detail");
        assert_eq!(detail.markdown, "# 标题\n\n正文");

        let rollback: NoteHistoryRollbackDto = serde_json::from_value(serde_json::json!({
            "version": 7,
            "updated_at": "2026-12-20T02:00:00.000Z",
            "markdown": "恢复后的正文",
            "title": "会议记录"
        }))
        .expect("rollback");
        assert_eq!(rollback.version, 7);
        assert_eq!(rollback.title, "会议记录");
        let serialized = serde_json::to_value(&rollback).expect("serialize rollback");
        assert_eq!(serialized["version"], 7);
    }

    #[test]
    fn http_stub_routes_list_read_and_rollback() {
        let history = serde_json::json!({
            "versions": [{
                "id": "v1", "created_at": "2026-12-19T08:00:00.000Z",
                "author": "u@example.com", "device": "笔记本",
                "chars": 3, "preview": "正文", "current": true
            }],
            "attribution": []
        });
        let detail = serde_json::json!({
            "id": "v1", "created_at": "2026-12-19T08:00:00.000Z",
            "author": "u@example.com", "device": "笔记本", "markdown": "正文"
        });
        let rollback = serde_json::json!({
            "version": 9, "updated_at": "2026-12-20T02:00:00.000Z",
            "markdown": "正文", "title": "标题"
        });
        let (port, handle) = spawn_stub(vec![
            (200, history),
            (200, detail),
            (200, rollback),
        ]);
        let endpoint = stub_endpoint(port);

        let listed = request_history_list(&endpoint, "za1.token", "note-1").expect("list");
        assert_eq!(listed.versions[0].id, "v1");
        let read = request_history_read(&endpoint, "za1.token", "note-1", "v1").expect("read");
        assert_eq!(read.markdown, "正文");
        let restored =
            request_history_rollback(&endpoint, "za1.token", "note-1", "v1").expect("rollback");
        assert_eq!(restored.version, 9);
        assert_eq!(restored.title, "标题");

        let seen = handle.join().expect("stub join");
        assert_eq!(seen.len(), 3);
        for raw in &seen {
            assert!(
                raw.contains("Authorization: Bearer za1.token\r\n"),
                "missing bearer header: {raw}"
            );
        }
        assert!(seen[0].starts_with("GET /api/vault/notes/note-1/history HTTP/1.1\r\n"));
        assert!(seen[1]
            .starts_with("GET /api/vault/notes/note-1/versions/v1 HTTP/1.1\r\n"));
        assert!(seen[2].starts_with("POST /api/vault/notes/note-1/rollback HTTP/1.1\r\n"));
        assert!(seen[2].contains("Authorization: Bearer za1.token\r\n"));
        let body_start = seen[2].find("\r\n\r\n").expect("body split") + 4;
        let body: serde_json::Value =
            serde_json::from_str(&seen[2][body_start..]).expect("rollback body json");
        assert_eq!(body, serde_json::json!({ "version_id": "v1" }));
    }

    #[test]
    fn http_stub_maps_not_found_message_and_auth_rejection() {
        let (port, handle) = spawn_stub(vec![
            (
                404,
                serde_json::json!({ "error": "not_found", "message": "这条笔记不存在" }),
            ),
            (
                401,
                serde_json::json!({ "error": "unauthorized", "message": "token expired" }),
            ),
        ]);
        let endpoint = stub_endpoint(port);

        let missing = request_history_list(&endpoint, "za1.token", "note-x").unwrap_err();
        assert_eq!(missing.code, ErrorCode::NotFound);
        assert_eq!(missing.message, "这条笔记不存在");
        assert_eq!(missing.detail.as_deref(), Some("not_found"));

        let rejected =
            request_history_read(&endpoint, "za1.token", "note-x", "v1").unwrap_err();
        assert_eq!(rejected.code, ErrorCode::InvalidQuery);
        assert_eq!(rejected.message, "登录状态已失效，请重新登录");
        assert!(devices::auth_rejected(&rejected));
        let _ = handle.join();
    }
}
