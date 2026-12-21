//! Tauri commands for the local MCP channel (settings UI + lifecycle).
//!
//! The MCP server itself lives in [`crate::mcp`]. This module owns the
//! process-wide runtime handle stored in [`AppState`], persists the
//! device-local config under `<vault>/.znotes/mcp.json`, starts/stops the
//! loopback listener, and turns vault mutations into the existing
//! `vault:changed` Tauri event so the open window refreshes its tree, note
//! list and editor (merging with unsaved edits through the existing remote
//! update path).

use std::sync::Arc;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use specta::Type;
use tauri::{AppHandle, Emitter, Manager, State};

use crate::mcp::config::{self, McpConfig};
use crate::mcp::http_client;
use crate::mcp::server::{self, McpHost};
use crate::mcp::tools::{self, ToolOutcome};
use crate::state::AppState;

use super::{AppError, ErrorCode};

/// Reason carried by `vault:changed` for MCP-originated edits.
pub const MCP_CHANGED_REASON: &str = "mcp";

/* -------------------------------------------------------------------------- */
/* DTOs                                                                        */
/* -------------------------------------------------------------------------- */

/// One tool in the settings page preview list.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
pub struct McpToolPreviewDto {
    pub name: String,
    pub description: String,
    pub read_only: bool,
}

/// Current MCP channel state plus the device-local config.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
pub struct McpStatusDto {
    /// Whether a vault is open (MCP can only be configured/run with a vault).
    pub available: bool,
    /// Whether the loopback server is listening right now.
    pub running: bool,
    /// Whether the saved config asks the server to run on vault open.
    pub enabled: bool,
    /// Configured (preferred) port.
    pub port: u32,
    /// Port actually bound (may differ after a port-conflict fallback).
    pub actual_port: Option<u32>,
    /// Full MCP endpoint URL when running, e.g. `http://127.0.0.1:3927/mcp`.
    pub url: Option<String>,
    /// When true, mutating tools are rejected.
    pub read_only: bool,
    /// When true, clients must send `Authorization: Bearer <token>`. Defaults
    /// to false: loopback-only access needs no auth and any Authorization
    /// header is ignored.
    pub require_auth: bool,
    /// Full bearer token (local settings page only; needed for config snippets).
    pub token: String,
    /// Masked token hint such as `••••••••abcd`.
    pub token_hint: String,
    /// Last start/bind error, if any.
    pub error: Option<String>,
    /// Informational notice (for example a port-conflict fallback).
    pub notice: Option<String>,
    /// Path of the running executable (for the `--mcp-stdio` snippet).
    pub executable_path: String,
    /// Tools exposed by the channel.
    pub tools: Vec<McpToolPreviewDto>,
}

/// Partial config update; omitted fields keep their stored value.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type, Default)]
pub struct McpConfigUpdateDto {
    #[serde(default)]
    pub enabled: Option<bool>,
    #[serde(default)]
    pub port: Option<u32>,
    #[serde(default)]
    pub read_only: Option<bool>,
    #[serde(default)]
    pub require_auth: Option<bool>,
}

/// Result of the settings page "test connection" probe.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
pub struct McpTestResultDto {
    pub ok: bool,
    pub message: String,
    pub latency_ms: Option<u32>,
    pub tool_count: Option<u32>,
}

/* -------------------------------------------------------------------------- */
/* Runtime state                                                               */
/* -------------------------------------------------------------------------- */

/// In-process MCP runtime owned by [`AppState`].
#[derive(Default)]
pub struct McpRuntime {
    /// Last loaded/saved config.
    pub config: McpConfig,
    /// Port the listener is bound to while running.
    pub running_port: Option<u16>,
    /// Last start/bind error.
    pub error: Option<String>,
    /// Informational notice (port fallback).
    pub notice: Option<String>,
    shutdown: Option<tokio::sync::oneshot::Sender<()>>,
}

impl std::fmt::Debug for McpRuntime {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("McpRuntime")
            .field("config", &self.config)
            .field("running_port", &self.running_port)
            .field("error", &self.error)
            .field("notice", &self.notice)
            .field("running", &self.shutdown.is_some())
            .finish()
    }
}

impl McpRuntime {
    /// Stop the listener (if any) and clear the running markers.
    pub fn stop(&mut self) {
        if let Some(sender) = self.shutdown.take() {
            let _ = sender.send(());
        }
        self.running_port = None;
        self.notice = None;
    }
}

/* -------------------------------------------------------------------------- */
/* Host bridge                                                                 */
/* -------------------------------------------------------------------------- */

/// [`McpHost`] backed by the Tauri app handle and [`AppState`].
struct TauriMcpHost {
    app: AppHandle,
    read_only: bool,
}

impl McpHost for TauriMcpHost {
    fn db_path(&self) -> Option<String> {
        let state = self.app.try_state::<AppState>()?;
        state
            .vault()
            .map(|vault| vault.db_path.to_string_lossy().into_owned())
    }

    fn read_only(&self) -> bool {
        self.read_only
    }

    fn notify_changed(&self, changes: &[ToolOutcome]) {
        let mut note_ids: Vec<i32> = Vec::new();
        let mut note_uids: Vec<String> = Vec::new();
        let mut removed_uids: Vec<String> = Vec::new();
        for change in changes {
            for id in &change.note_ids {
                let id = *id as i32;
                if !note_ids.contains(&id) {
                    note_ids.push(id);
                }
            }
            for uid in &change.note_uids {
                if !note_uids.contains(uid) {
                    note_uids.push(uid.clone());
                }
            }
            for uid in &change.removed_uids {
                if !removed_uids.contains(uid) {
                    removed_uids.push(uid.clone());
                }
            }
        }
        if note_ids.is_empty() && note_uids.is_empty() && removed_uids.is_empty() {
            return;
        }
        // Reuse the whole-vault refresh event the shell already handles: it
        // refreshes the tree/list and folds the new body into the open editor
        // (merging unsaved local edits) without any new frontend listener.
        let payload = serde_json::json!({
            "reason": MCP_CHANGED_REASON,
            "note_uids": note_uids,
            "changed_note_ids": note_ids,
            "removed_uids": removed_uids,
            "version": 0,
        });
        let _ = self
            .app
            .emit(crate::commands::vault_sync::VAULT_CHANGED_EVENT, payload);
        // MCP tools (notably `upload_file`) write attachments straight through
        // the core importer, bypassing the Tauri attachment commands that nudge
        // the live worker. Wake it here so missing server attachments upload
        // on the next pass instead of waiting for the periodic re-check.
        super::vault_sync::notify_attachments_changed();
    }
}

/* -------------------------------------------------------------------------- */
/* Lifecycle helpers                                                           */
/* -------------------------------------------------------------------------- */

/// Start (or restart) the loopback server with `config`. The listener is bound
/// synchronously so port-conflict fallback and errors are known immediately;
/// the accept loop then runs on Tauri's async runtime.
fn start_with_config(
    app: &AppHandle,
    state: &AppState,
    config: &McpConfig,
) -> Result<(), String> {
    {
        let mut runtime = state.mcp();
        runtime.stop();
        runtime.error = None;
        runtime.config = config.clone();
    }
    let (std_listener, actual_port) = server::bind_loopback(config.port)?;
    let host = Arc::new(TauriMcpHost {
        app: app.clone(),
        read_only: config.read_only,
    });
    let token = config.token.clone();
    let require_auth = config.require_auth;
    let (shutdown_tx, shutdown_rx) = tokio::sync::oneshot::channel();
    tauri::async_runtime::spawn(async move {
        match tokio::net::TcpListener::from_std(std_listener) {
            Ok(listener) => {
                server::serve(listener, actual_port, token, require_auth, host, shutdown_rx).await
            }
            Err(error) => eprintln!("znotes-mcp: failed to convert the loopback listener: {error}"),
        }
    });
    let mut runtime = state.mcp();
    runtime.shutdown = Some(shutdown_tx);
    runtime.running_port = Some(actual_port);
    runtime.config = config.clone();
    runtime.error = None;
    runtime.notice = if actual_port != config.port {
        Some(format!(
            "端口 {} 已被占用，已自动改用 {}",
            config.port, actual_port
        ))
    } else {
        None
    };
    Ok(())
}

/// Called by `open_vault` once the vault paths are stored: load this vault's
/// MCP config and start the server when enabled.
pub(crate) fn on_vault_opened(app: &AppHandle, state: &AppState) {
    let Some(vault) = state.vault() else {
        return;
    };
    let config = config::load_or_init_config(&vault.vault_path);
    {
        let mut runtime = state.mcp();
        runtime.stop();
        runtime.error = None;
        runtime.config = config.clone();
    }
    if config.enabled {
        if let Err(error) = start_with_config(app, state, &config) {
            let mut runtime = state.mcp();
            runtime.stop();
            runtime.error = Some(error);
            runtime.config = config;
        }
    }
}

/// Stop the server when the application is exiting.
pub(crate) fn stop_for_exit(app: &AppHandle) {
    if let Some(state) = app.try_state::<AppState>() {
        state.mcp().stop();
    }
}

/* -------------------------------------------------------------------------- */
/* Status & config                                                             */
/* -------------------------------------------------------------------------- */

fn tool_previews() -> Vec<McpToolPreviewDto> {
    tools::tool_previews()
        .into_iter()
        .map(|preview| McpToolPreviewDto {
            name: preview.name,
            description: preview.description,
            read_only: preview.read_only,
        })
        .collect()
}

fn executable_path() -> String {
    std::env::current_exe()
        .map(|path| path.to_string_lossy().into_owned())
        .unwrap_or_else(|_| "znotes-desktop.exe".to_string())
}

/// Build the status DTO from the open vault and runtime state.
pub(crate) fn status_for(state: &AppState) -> McpStatusDto {
    let vault = state.vault();
    let config = match &vault {
        Some(vault) => {
            let config = config::load_or_init_config(&vault.vault_path);
            let mut runtime = state.mcp();
            runtime.config = config.clone();
            config
        }
        None => McpConfig::default(),
    };
    let runtime = state.mcp();
    let actual_port = runtime.running_port;
    McpStatusDto {
        available: vault.is_some(),
        running: actual_port.is_some(),
        enabled: config.enabled,
        port: u32::from(config.port),
        actual_port: actual_port.map(u32::from),
        url: actual_port.map(|port| format!("http://127.0.0.1:{port}/mcp")),
        read_only: config.read_only,
        require_auth: config.require_auth,
        token_hint: config.token_hint(),
        token: config.token.clone(),
        error: runtime.error.clone(),
        notice: runtime.notice.clone(),
        executable_path: executable_path(),
        tools: tool_previews(),
    }
}

fn apply_config_update(
    config: &mut McpConfig,
    update: &McpConfigUpdateDto,
) -> Result<(), AppError> {
    if let Some(enabled) = update.enabled {
        config.enabled = enabled;
    }
    if let Some(port) = update.port {
        let port = u16::try_from(port).map_err(|_| {
            AppError::new(
                ErrorCode::InvalidQuery,
                format!(
                    "端口必须在 {}–{} 之间",
                    config::MCP_MIN_PORT,
                    config::MCP_MAX_PORT
                ),
            )
        })?;
        config.port =
            config::validate_port(port).map_err(|message| AppError::new(ErrorCode::InvalidQuery, message))?;
    }
    if let Some(read_only) = update.read_only {
        config.read_only = read_only;
    }
    if let Some(require_auth) = update.require_auth {
        config.require_auth = require_auth;
    }
    Ok(())
}

fn apply_and_restart(
    app: &AppHandle,
    state: &AppState,
    config: McpConfig,
) -> Result<McpStatusDto, AppError> {
    {
        let mut runtime = state.mcp();
        runtime.config = config.clone();
        runtime.error = None;
    }
    if config.enabled {
        if let Err(error) = start_with_config(app, state, &config) {
            let mut runtime = state.mcp();
            runtime.stop();
            runtime.error = Some(error);
            runtime.config = config;
        }
    } else {
        let mut runtime = state.mcp();
        runtime.stop();
        runtime.error = None;
    }
    Ok(status_for(state))
}

fn update_config_inner(
    app: &AppHandle,
    state: &AppState,
    update: McpConfigUpdateDto,
) -> Result<McpStatusDto, AppError> {
    let vault = state
        .vault()
        .ok_or_else(|| AppError::new(ErrorCode::InvalidQuery, "尚未打开笔记库"))?;
    let mut config = config::load_or_init_config(&vault.vault_path);
    apply_config_update(&mut config, &update)?;
    config::save_config(&vault.vault_path, &config)
        .map_err(|error| AppError::with_detail(ErrorCode::Io, "无法保存 MCP 配置", error))?;
    apply_and_restart(app, state, config)
}

fn regenerate_token_inner(app: &AppHandle, state: &AppState) -> Result<McpStatusDto, AppError> {
    let vault = state
        .vault()
        .ok_or_else(|| AppError::new(ErrorCode::InvalidQuery, "尚未打开笔记库"))?;
    let mut config = config::load_or_init_config(&vault.vault_path);
    config.token = config::generate_token();
    config::save_config(&vault.vault_path, &config)
        .map_err(|error| AppError::with_detail(ErrorCode::Io, "无法保存 MCP 配置", error))?;
    apply_and_restart(app, state, config)
}

fn run_test_probe(port: u16, token: &str) -> McpTestResultDto {
    let started = Instant::now();
    let initialize = r#"{"jsonrpc":"2.0","id":"znotes-test-1","method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"znotes-settings","version":"0.1.0"}}}"#;
    let response = match http_client::post_json(port, token, initialize, Duration::from_secs(4)) {
        Ok(response) => response,
        Err(error) => {
            return McpTestResultDto {
                ok: false,
                message: error,
                latency_ms: None,
                tool_count: None,
            }
        }
    };
    if response.status == 401 {
        return McpTestResultDto {
            ok: false,
            message: "访问令牌校验失败（HTTP 401）".to_string(),
            latency_ms: None,
            tool_count: None,
        };
    }
    if response.status != 200 {
        return McpTestResultDto {
            ok: false,
            message: format!("MCP 服务返回异常状态（HTTP {}）", response.status),
            latency_ms: None,
            tool_count: None,
        };
    }
    let initialize_body: serde_json::Value = match serde_json::from_str(&response.body) {
        Ok(value) => value,
        Err(_) => {
            return McpTestResultDto {
                ok: false,
                message: "MCP 服务返回了无法解析的响应".to_string(),
                latency_ms: None,
                tool_count: None,
            }
        }
    };
    if initialize_body
        .pointer("/result/serverInfo/name")
        .and_then(|value| value.as_str())
        != Some(config::MCP_SERVER_NAME)
    {
        return McpTestResultDto {
            ok: false,
            message: "MCP 服务响应格式不符合预期".to_string(),
            latency_ms: None,
            tool_count: None,
        };
    }
    let list = r#"{"jsonrpc":"2.0","id":"znotes-test-2","method":"tools/list"}"#;
    let tool_count = match http_client::post_json(port, token, list, Duration::from_secs(4)) {
        Ok(response) if response.status == 200 => serde_json::from_str::<serde_json::Value>(
            &response.body,
        )
        .ok()
        .and_then(|value| {
            value
                .pointer("/result/tools")
                .and_then(|tools| tools.as_array())
                .map(|tools| tools.len() as u32)
        }),
        _ => None,
    };
    let latency_ms = started.elapsed().as_millis().min(u128::from(u32::MAX)) as u32;
    McpTestResultDto {
        ok: true,
        message: match tool_count {
            Some(count) => format!("连接成功，{count} 个工具可用"),
            None => "连接成功".to_string(),
        },
        latency_ms: Some(latency_ms),
        tool_count,
    }
}

/* -------------------------------------------------------------------------- */
/* Commands                                                                    */
/* -------------------------------------------------------------------------- */

/// Current MCP channel status and device-local config.
#[tauri::command]
pub fn mcp_server_status(state: State<'_, AppState>) -> McpStatusDto {
    status_for(state.inner())
}

/// Update enabled/port/read-only and apply immediately (restart if enabled).
#[tauri::command]
pub fn mcp_server_update_config(
    app: AppHandle,
    state: State<'_, AppState>,
    update: McpConfigUpdateDto,
) -> Result<McpStatusDto, AppError> {
    update_config_inner(&app, state.inner(), update)
}

/// Enable and start the MCP server.
#[tauri::command]
pub fn mcp_server_start(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<McpStatusDto, AppError> {
    update_config_inner(
        &app,
        state.inner(),
        McpConfigUpdateDto {
            enabled: Some(true),
            ..McpConfigUpdateDto::default()
        },
    )
}

/// Disable and stop the MCP server.
#[tauri::command]
pub fn mcp_server_stop(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<McpStatusDto, AppError> {
    update_config_inner(
        &app,
        state.inner(),
        McpConfigUpdateDto {
            enabled: Some(false),
            ..McpConfigUpdateDto::default()
        },
    )
}

/// Generate a new bearer token (the old token stops working immediately).
#[tauri::command]
pub fn mcp_server_regenerate_token(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<McpStatusDto, AppError> {
    regenerate_token_inner(&app, state.inner())
}

/// Probe the running server (sends the configured token only when token
/// protection is enabled; the default no-auth loopback server needs none).
#[tauri::command]
pub async fn mcp_server_test(
    state: State<'_, AppState>,
) -> Result<McpTestResultDto, AppError> {
    let info = {
        let runtime = state.mcp();
        runtime.running_port.map(|port| {
            let token = if runtime.config.require_auth {
                runtime.config.token.clone()
            } else {
                String::new()
            };
            (port, token)
        })
    };
    let Some((port, token)) = info else {
        return Ok(McpTestResultDto {
            ok: false,
            message: "MCP 服务未启动，请先启用 MCP 通道".to_string(),
            latency_ms: None,
            tool_count: None,
        });
    };
    tauri::async_runtime::spawn_blocking(move || run_test_probe(port, &token))
        .await
        .map_err(|error| AppError::with_detail(ErrorCode::Internal, "测试连接失败", error.to_string()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::state::VaultPaths;
    use std::path::{Path, PathBuf};
    use std::time::{SystemTime, UNIX_EPOCH};

    fn temp_vault(name: &str) -> (PathBuf, PathBuf) {
        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let root = std::env::temp_dir().join(format!(
            "znotes-mcp-commands-{name}-{}-{stamp}",
            std::process::id()
        ));
        let db_path = root.join(".znotes").join("index.db");
        std::fs::create_dir_all(root.join(".znotes")).unwrap();
        let _ = znotes_core::db::open_db(&db_path).unwrap();
        (root, db_path)
    }

    fn state_with_vault(root: &Path, db_path: &Path) -> AppState {
        let state = AppState::default();
        state.set_vault(VaultPaths {
            vault_path: root.to_path_buf(),
            db_path: db_path.to_path_buf(),
            notes_dir: "notes".into(),
            capture_dir: "inbox".into(),
        });
        state
    }

    #[test]
    fn host_notify_wakes_the_live_attachment_upload() {
        // MCP tools (upload_file etc.) write attachments through the core
        // importer; the host callback must nudge the live worker after the
        // vault refresh event so the server-missing attachment uploads promptly.
        let source = include_str!("mcp.rs");
        let start = source.find("fn notify_changed").expect("notify_changed");
        let end = source[start..]
            .find("Lifecycle helpers")
            .map(|offset| start + offset)
            .expect("section marker");
        let body = &source[start..end];
        let emit_at = body.find("VAULT_CHANGED_EVENT").expect("vault:changed emit");
        let notify_at = body
            .find("super::vault_sync::notify_attachments_changed();")
            .expect("attachment notify");
        assert!(notify_at > emit_at, "notify runs after emitting vault:changed");
    }

    #[test]
    fn status_reports_disabled_opt_in_config_with_tools_and_masked_token() {
        let (root, db_path) = temp_vault("status");
        let state = state_with_vault(&root, &db_path);
        let status = status_for(&state);
        assert!(status.available);
        assert!(!status.running);
        assert!(!status.enabled);
        assert_eq!(status.port, 3927);
        assert_eq!(status.actual_port, None);
        assert_eq!(status.url, None);
        assert!(!status.read_only);
        assert!(!status.require_auth, "loopback needs no auth by default");
        assert!(status.token.starts_with("znmcp_"));
        assert_eq!(status.token_hint, config::token_hint(&status.token));
        assert!(!status.token_hint.contains(&status.token[..10]));
        assert_eq!(status.error, None);
        assert_eq!(status.tools.len(), tools::TOOL_NAMES.len());
        assert!(status.tools.iter().any(|tool| tool.name == "read_note" && tool.read_only));
        assert!(status.tools.iter().any(|tool| tool.name == "update_note" && !tool.read_only));
        assert!(!status.executable_path.is_empty());
        // The device-local config file exists under `.znotes/mcp.json`.
        assert!(config::mcp_config_path(&root).exists());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn status_reflects_the_running_port_and_url() {
        let (root, db_path) = temp_vault("running");
        let state = state_with_vault(&root, &db_path);
        {
            let mut runtime = state.mcp();
            runtime.running_port = Some(4011);
            runtime.notice = Some("端口 3927 已被占用，已自动改用 4011".into());
        }
        let status = status_for(&state);
        assert!(status.running);
        assert_eq!(status.actual_port, Some(4011));
        assert_eq!(status.url.as_deref(), Some("http://127.0.0.1:4011/mcp"));
        assert!(status.notice.as_deref().unwrap().contains("4011"));
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn status_without_vault_is_unavailable_and_default() {
        let state = AppState::default();
        let status = status_for(&state);
        assert!(!status.available);
        assert!(!status.running);
        assert!(!status.enabled);
        assert_eq!(status.port, 3927);
        assert!(!status.require_auth);
        assert!(status.token.is_empty());
        assert_eq!(status.tools.len(), tools::TOOL_NAMES.len());
    }

    #[test]
    fn config_update_validates_port_and_updates_fields() {
        let mut config = McpConfig::default();
        let bad = apply_config_update(
            &mut config,
            &McpConfigUpdateDto {
                port: Some(80),
                ..McpConfigUpdateDto::default()
            },
        )
        .unwrap_err();
        assert_eq!(bad.code, ErrorCode::InvalidQuery);
        assert_eq!(config.port, 3927, "invalid port leaves the config untouched");

        let overflow = apply_config_update(
            &mut config,
            &McpConfigUpdateDto {
                port: Some(70_000),
                ..McpConfigUpdateDto::default()
            },
        )
        .unwrap_err();
        assert_eq!(overflow.code, ErrorCode::InvalidQuery);

        apply_config_update(
            &mut config,
            &McpConfigUpdateDto {
                enabled: Some(true),
                port: Some(4123),
                read_only: Some(true),
                require_auth: Some(true),
            },
        )
        .unwrap();
        assert!(config.enabled);
        assert_eq!(config.port, 4123);
        assert!(config.read_only);
        assert!(config.require_auth);

        apply_config_update(
            &mut config,
            &McpConfigUpdateDto {
                read_only: Some(false),
                ..McpConfigUpdateDto::default()
            },
        )
        .unwrap();
        assert_eq!(config.port, 4123, "omitted fields keep their value");
        assert!(!config.read_only);
        assert!(config.require_auth, "omitted require_auth keeps its value");

        apply_config_update(
            &mut config,
            &McpConfigUpdateDto {
                require_auth: Some(false),
                ..McpConfigUpdateDto::default()
            },
        )
        .unwrap();
        assert!(!config.require_auth);
    }

    #[test]
    fn status_reflects_saved_require_auth_flag() {
        let (root, db_path) = temp_vault("require-auth-status");
        let state = state_with_vault(&root, &db_path);
        let mut config = config::load_or_init_config(&root);
        assert!(!config.require_auth, "fresh config defaults to no auth");
        config.require_auth = true;
        config::save_config(&root, &config).unwrap();
        let status = status_for(&state);
        assert!(status.require_auth);
        assert_eq!(status.token, config.token, "token is preserved");
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn runtime_stop_signals_shutdown_and_clears_running_markers() {
        let (shutdown_tx, mut shutdown_rx) = tokio::sync::oneshot::channel();
        let mut runtime = McpRuntime {
            running_port: Some(4011),
            notice: Some("fallback".into()),
            shutdown: Some(shutdown_tx),
            ..McpRuntime::default()
        };
        runtime.stop();
        assert_eq!(runtime.running_port, None);
        assert_eq!(runtime.notice, None);
        assert!(matches!(shutdown_rx.try_recv(), Ok(())));
        assert!(runtime.shutdown.is_none());
        // Stopping twice is harmless.
        runtime.stop();
    }

    #[test]
    fn test_probe_reports_not_running_without_a_listener() {
        let (root, db_path) = temp_vault("probe");
        let state = state_with_vault(&root, &db_path);
        // Without a running server the probe would try to connect; exercise
        // the helper against a closed port instead.
        let (listener, port) = server::bind_loopback(0).unwrap();
        drop(listener);
        let result = run_test_probe(port, "znmcp_invalid");
        assert!(!result.ok);
        assert!(!result.message.is_empty());
        let _ = std::fs::remove_dir_all(&root);
        let _ = state;
    }

    #[tokio::test]
    async fn test_probe_succeeds_against_a_live_server_and_rejects_bad_token() {
        let (root, db_path) = temp_vault("live");
        let host = Arc::new(TestProbeHost {
            db_path: db_path.to_string_lossy().into_owned(),
        });
        let (std_listener, port) = server::bind_loopback(0).unwrap();
        let listener = tokio::net::TcpListener::from_std(std_listener).unwrap();
        let (shutdown_tx, shutdown_rx) = tokio::sync::oneshot::channel();
        let token = "znmcp_live_probe_token".to_string();
        let serve_token = token.clone();
        tokio::spawn(async move {
            server::serve(listener, port, serve_token, true, host, shutdown_rx).await;
        });
        let output = tokio::task::spawn_blocking(move || {
            (run_test_probe(port, &token), run_test_probe(port, "wrong-token"))
        })
        .await
        .unwrap();
        assert!(output.0.ok, "{:?}", output.0);
        assert_eq!(output.0.tool_count, Some(tools::TOOL_NAMES.len() as u32));
        assert!(output.0.message.contains("连接成功"));
        assert!(output.0.latency_ms.is_some());
        assert!(!output.1.ok);
        assert!(output.1.message.contains("401"));
        let _ = shutdown_tx.send(());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[tokio::test]
    async fn test_probe_without_token_succeeds_against_a_no_auth_server() {
        let (root, db_path) = temp_vault("live-no-auth");
        let host = Arc::new(TestProbeHost {
            db_path: db_path.to_string_lossy().into_owned(),
        });
        let (std_listener, port) = server::bind_loopback(0).unwrap();
        let listener = tokio::net::TcpListener::from_std(std_listener).unwrap();
        let (shutdown_tx, shutdown_rx) = tokio::sync::oneshot::channel();
        tokio::spawn(async move {
            server::serve(
                listener,
                port,
                "znmcp_unused_token".to_string(),
                false,
                host,
                shutdown_rx,
            )
            .await;
        });
        let output = tokio::task::spawn_blocking(move || {
            (run_test_probe(port, ""), run_test_probe(port, "stale-token"))
        })
        .await
        .unwrap();
        assert!(output.0.ok, "{:?}", output.0);
        assert_eq!(output.0.tool_count, Some(tools::TOOL_NAMES.len() as u32));
        assert!(output.1.ok, "stale Authorization is ignored without require_auth: {:?}", output.1);
        let _ = shutdown_tx.send(());
        let _ = std::fs::remove_dir_all(&root);
    }

    struct TestProbeHost {
        db_path: String,
    }

    impl McpHost for TestProbeHost {
        fn db_path(&self) -> Option<String> {
            Some(self.db_path.clone())
        }

        fn read_only(&self) -> bool {
            false
        }

        fn notify_changed(&self, _changes: &[ToolOutcome]) {}
    }
}
