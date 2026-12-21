//! AI assistant commands: synced preferences, provider configuration, model
//! listing, the Rust-side tool-calling chat loop and usage summaries.
//!
//! The HTTP transport is a blocking OpenAI-compatible client built on `ureq`
//! with `rustls` + `ring` (pure Rust, bundled webpki roots) so DeepSeek's
//! official `https://api.deepseek.com` endpoint works alongside custom
//! endpoints. The agent loop itself lives in `znotes_core::ai` and executes
//! note tools directly against the vault SQLite database.
//!
//! Streaming events are emitted to the frontend on the `ai:event` Tauri event
//! as `{ request_id, session_id, kind, ... }` objects.

use std::collections::{BTreeMap, HashMap};
use std::io::{BufRead, BufReader, Read};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::atomic::AtomicU64;
use std::sync::{mpsc, Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use specta::Type;
use tauri::{AppHandle, Emitter, State};

use znotes_core::ai::agent::{AgentEvent, AgentOptions, AiError, ChatTransport, NoteContext};
use znotes_core::ai::config::{
    default_models_for_provider, parse_error_body, parse_models_payload, AiConfig,
};
use znotes_core::ai::preferences::{
    load_preferences, now_iso_utc, save_preferences, EditorPreferences, Preferences,
};
use znotes_core::ai::protocol::{
    parse_chat_response, parse_sse_data, sse_data_from_line, sse_error_message,
    validate_image_data_url, ChatMessage, ChatResponse, SseAccumulator, SseEvent,
    MAX_IMAGES_PER_MESSAGE,
};
use znotes_core::ai::usage::{now_ms, record_usage, usage_summary, UsageRecord};
use znotes_core::ai::usage::now_ms as usage_now_ms;
use znotes_core::ai::{execute_tool, execute_tool_with_options, run_agent_with_runner, ToolExecution};
use znotes_core::db::open_db;

use super::{AppError, ErrorCode};
use crate::state::AppState;

/// Tauri event carrying streaming chat / tool events.
pub const AI_EVENT: &str = "ai:event";

/* -------------------------------------------------------------------------- */
/* DTOs                                                                        */
/* -------------------------------------------------------------------------- */

/// Editor preferences carried in the synced preferences document.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
pub struct EditorPreferencesDto {
    pub autosave_delay_ms: u32,
    pub snapshot_interval_ms: u32,
    pub first_line_indent: bool,
}

impl From<&EditorPreferences> for EditorPreferencesDto {
    fn from(value: &EditorPreferences) -> Self {
        Self {
            autosave_delay_ms: value.autosave_delay_ms,
            snapshot_interval_ms: value.snapshot_interval_ms,
            first_line_indent: value.first_line_indent,
        }
    }
}

impl From<&EditorPreferencesDto> for EditorPreferences {
    fn from(value: &EditorPreferencesDto) -> Self {
        Self {
            autosave_delay_ms: value.autosave_delay_ms,
            snapshot_interval_ms: value.snapshot_interval_ms,
            first_line_indent: value.first_line_indent,
        }
    }
}

/// Masked view of the AI provider config (never includes the raw API key).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Type)]
pub struct AiConfigDto {
    pub provider: String,
    pub base_url: String,
    pub model: String,
    pub context_length: Option<u32>,
    pub supports_images: bool,
    pub temperature: Option<f64>,
    /// Whether an API key is stored for this vault.
    pub api_key_set: bool,
    /// Masked hint such as `••••abcd` (`""` when no key is stored).
    pub api_key_hint: String,
    pub updated_at: String,
}

impl From<&AiConfig> for AiConfigDto {
    fn from(value: &AiConfig) -> Self {
        Self {
            provider: value.provider.clone(),
            base_url: value.base_url.clone(),
            model: value.model.clone(),
            context_length: value.context_length,
            supports_images: value.supports_images,
            temperature: value.temperature,
            api_key_set: !value.api_key.trim().is_empty(),
            api_key_hint: value.api_key_hint(),
            updated_at: value.updated_at.clone(),
        }
    }
}

/// Synced preferences as the frontend sees them.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Type)]
pub struct PreferencesDto {
    pub theme: Option<String>,
    pub editor: EditorPreferencesDto,
    pub ai: AiConfigDto,
    pub updated_at: String,
}

impl From<&Preferences> for PreferencesDto {
    fn from(value: &Preferences) -> Self {
        Self {
            theme: value.theme.clone(),
            editor: EditorPreferencesDto::from(&value.editor),
            ai: AiConfigDto::from(&value.ai),
            updated_at: value.updated_at.clone(),
        }
    }
}

/// Partial update for theme / editor preferences (`None` keeps the field).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type, Default)]
pub struct PreferencesUpdateDto {
    #[serde(default)]
    pub theme: Option<String>,
    #[serde(default)]
    pub editor: Option<EditorPreferencesDto>,
}

/// Full AI provider config update. `api_key: None` keeps the stored key;
/// `Some("")` clears it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Type)]
pub struct AiConfigUpdateDto {
    pub provider: String,
    pub base_url: String,
    pub model: String,
    pub context_length: Option<u32>,
    pub supports_images: bool,
    pub temperature: Option<f64>,
    #[serde(default)]
    pub api_key: Option<String>,
}

/// Request for `ai_list_models`: optional unsaved overrides (the settings form
/// can fetch models before saving the config).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Type, Default)]
pub struct AiModelsRequestDto {
    #[serde(default)]
    pub provider: Option<String>,
    #[serde(default)]
    pub base_url: Option<String>,
    #[serde(default)]
    pub api_key: Option<String>,
}

/// One model in the list response.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Type)]
pub struct AiModelDto {
    pub id: String,
    pub owned_by: Option<String>,
    pub context_length: Option<u32>,
    pub supports_images: bool,
    /// `server` | `inferred` | `unknown`.
    pub capability_source: String,
}

/// Model list result. Fetch failures are reported as `fetched: false` with a
/// friendly `notice` (plus built-in DeepSeek models) instead of an error, so
/// the user can always type a model name manually.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Type)]
pub struct AiModelsDto {
    pub models: Vec<AiModelDto>,
    pub fetched: bool,
    pub notice: Option<String>,
}

/// Current-note context supplied by the editor.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Type, Default)]
pub struct AiChatNoteContextDto {
    #[serde(default)]
    pub note_id: Option<i32>,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub markdown: Option<String>,
}

/// One image attached to a chat message (base64 data URL).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Type)]
pub struct AiChatImageDto {
    pub data_url: String,
}

/// One conversation turn from the frontend.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Type)]
pub struct AiChatMessageDto {
    pub role: String,
    pub content: String,
    #[serde(default)]
    pub images: Vec<AiChatImageDto>,
}

/// Request for a lightweight one-shot conversation summary (auto-compaction).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Type)]
pub struct AiSummarizeRequestDto {
    pub request_id: String,
    pub text: String,
    #[serde(default)]
    pub max_chars: Option<u32>,
}

/// Result of one conversation summary call.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Type)]
pub struct AiSummarizeResultDto {
    pub summary: String,
}

/// Start a chat turn.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Type)]
pub struct AiChatRequestDto {
    pub request_id: String,
    pub session_id: String,
    pub messages: Vec<AiChatMessageDto>,
    #[serde(default)]
    pub note_context: Option<AiChatNoteContextDto>,
}

/// Returned immediately by `ai_chat`; progress arrives on `ai:event`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
pub struct AiChatStartedDto {
    pub request_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type, Default)]
pub struct AiUsageTotalsDto {
    #[specta(type = f64)]
    pub requests: u64,
    #[specta(type = f64)]
    pub prompt_tokens: u64,
    #[specta(type = f64)]
    pub completion_tokens: u64,
    #[specta(type = f64)]
    pub total_tokens: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
pub struct AiUsageDailyDto {
    pub date: String,
    #[specta(type = f64)]
    pub requests: u64,
    #[specta(type = f64)]
    pub prompt_tokens: u64,
    #[specta(type = f64)]
    pub completion_tokens: u64,
    #[specta(type = f64)]
    pub total_tokens: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
pub struct AiUsageModelDto {
    pub provider: String,
    pub model: String,
    #[specta(type = f64)]
    pub requests: u64,
    #[specta(type = f64)]
    pub prompt_tokens: u64,
    #[specta(type = f64)]
    pub completion_tokens: u64,
    #[specta(type = f64)]
    pub total_tokens: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type, Default)]
pub struct AiUsageSummaryDto {
    pub days: u32,
    pub start_date: String,
    pub end_date: String,
    pub totals: AiUsageTotalsDto,
    pub daily: Vec<AiUsageDailyDto>,
    pub by_model: Vec<AiUsageModelDto>,
}

/// Result of one Rust note tool invocation (`ai_note_tool`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
pub struct AiToolResultDto {
    pub ok: bool,
    /// JSON string returned to the sandbox / model.
    pub content: String,
    pub summary: String,
    pub mutated: bool,
    pub note_id: Option<i32>,
    pub created_note_id: Option<i32>,
    pub note_ids: Vec<i32>,
}

impl From<ToolExecution> for AiToolResultDto {
    fn from(value: ToolExecution) -> Self {
        Self {
            ok: value.ok,
            content: value.content,
            summary: value.summary,
            mutated: value.mutated,
            note_id: value.note_id.map(|id| id.clamp(i32::MIN as i64, i32::MAX as i64) as i32),
            created_note_id: value
                .created_note_id
                .map(|id| id.clamp(i32::MIN as i64, i32::MAX as i64) as i32),
            note_ids: value
                .note_ids
                .into_iter()
                .map(|id| id.clamp(i32::MIN as i64, i32::MAX as i64) as i32)
                .collect(),
        }
    }
}

/// Result of the sandboxed JavaScript execution sent back by the frontend.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type, Default)]
pub struct AiJsResultDto {
    pub ok: bool,
    #[serde(default)]
    pub value: Option<String>,
    #[serde(default)]
    pub stdout: Option<String>,
    #[serde(default)]
    pub error: Option<String>,
    #[serde(default)]
    pub note_ids: Vec<i32>,
    #[serde(default)]
    pub mutated: bool,
}

/// Response of the desktop HTTP proxy used by sandboxed `fetch`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
pub struct AiFetchResponseDto {
    pub status: u32,
    pub ok: bool,
    pub headers: BTreeMap<String, String>,
    pub body: String,
    pub truncated: bool,
}

/* -------------------------------------------------------------------------- */
/* Shared helpers                                                              */
/* -------------------------------------------------------------------------- */

fn vault_root(state: &AppState) -> Result<PathBuf, AppError> {
    state
        .vault()
        .map(|vault| vault.vault_path)
        .ok_or_else(|| AppError::new(ErrorCode::InvalidQuery, "尚未打开笔记库"))
}

/// Process-wide lock serialising preferences read-modify-write and snapshot
/// preference applies.
pub(crate) fn preferences_lock() -> &'static Mutex<()> {
    static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| Mutex::new(()))
}

fn io_error(context: &str, error: impl std::fmt::Display) -> AppError {
    AppError::with_detail(ErrorCode::Io, context, error.to_string())
}

/* -------------------------------------------------------------------------- */
/* Preferences commands                                                        */
/* -------------------------------------------------------------------------- */

/// Read the vault's synced preferences (masked AI config; no raw API key).
#[tauri::command]
pub fn preferences_get(state: State<'_, AppState>) -> Result<PreferencesDto, AppError> {
    let root = vault_root(&state)?;
    let _guard = preferences_lock().lock().unwrap_or_else(|error| error.into_inner());
    Ok(PreferencesDto::from(&load_preferences(&root)))
}

/// Update theme / editor preferences and bump `updated_at`.
#[tauri::command]
pub fn preferences_update(
    state: State<'_, AppState>,
    input: PreferencesUpdateDto,
) -> Result<PreferencesDto, AppError> {
    let root = vault_root(&state)?;
    let _guard = preferences_lock().lock().unwrap_or_else(|error| error.into_inner());
    let mut prefs = load_preferences(&root);
    if let Some(theme) = input.theme.as_deref() {
        prefs.theme = Some(theme.to_string());
    }
    if let Some(editor) = &input.editor {
        prefs.editor = EditorPreferences::from(editor);
    }
    prefs.normalize();
    let now = now_iso_utc();
    prefs.updated_at = now;
    save_preferences(&root, &prefs).map_err(|error| io_error("无法保存偏好设置", error))?;
    Ok(PreferencesDto::from(&prefs))
}

/// Update the AI provider config (keeps the stored key when `api_key` is
/// `None`; clears it when `Some("")`).
#[tauri::command]
pub fn ai_config_update(
    state: State<'_, AppState>,
    input: AiConfigUpdateDto,
) -> Result<PreferencesDto, AppError> {
    let root = vault_root(&state)?;
    let _guard = preferences_lock().lock().unwrap_or_else(|error| error.into_inner());
    let mut prefs = load_preferences(&root);
    let now = now_iso_utc();
    let provider = if input.provider.trim().eq_ignore_ascii_case("custom") {
        "custom"
    } else {
        "deepseek"
    };
    let mut ai = prefs.ai.clone();
    let previous_provider = ai.provider.clone();
    ai.provider = provider.to_string();
    ai.base_url = input.base_url.clone();
    ai.model = input.model.clone();
    ai.context_length = input.context_length;
    ai.supports_images = input.supports_images;
    ai.temperature = input.temperature;
    if let Some(key) = input.api_key {
        ai.api_key = key.trim().to_string();
    }
    ai.updated_at = now.clone();
    ai.normalize();
    // Switching provider with an empty URL falls back to that provider's
    // default; switching to DeepSeek from a custom URL keeps an explicit URL.
    if ai.base_url.is_empty() && ai.provider == "deepseek" {
        ai.base_url = znotes_core::ai::DEEPSEEK_BASE_URL.to_string();
    }
    if ai.model.is_empty() && ai.provider == "deepseek" {
        ai.model = znotes_core::ai::DEFAULT_MODEL.to_string();
    }
    if previous_provider != ai.provider && ai.provider == "deepseek" && ai.base_url.is_empty() {
        ai.base_url = znotes_core::ai::DEEPSEEK_BASE_URL.to_string();
    }
    prefs.ai = ai;
    prefs.normalize();
    prefs.updated_at = now;
    save_preferences(&root, &prefs).map_err(|error| io_error("无法保存 AI 配置", error))?;
    Ok(PreferencesDto::from(&prefs))
}

/* -------------------------------------------------------------------------- */
/* HTTP transport (OpenAI-compatible over HTTPS)                               */
/* -------------------------------------------------------------------------- */

fn http_agent_with_timeout(timeout: Duration) -> ureq::Agent {
    #[allow(deprecated)]
    let provider = std::sync::Arc::new(rustls::crypto::ring::default_provider());
    let tls = ureq::tls::TlsConfig::builder()
        .provider(ureq::tls::TlsProvider::Rustls)
        .root_certs(ureq::tls::RootCerts::WebPki)
        .unversioned_rustls_crypto_provider(provider)
        .build();
    let config = ureq::Agent::config_builder()
        .timeout_global(Some(timeout))
        .timeout_connect(Some(timeout.min(Duration::from_secs(AI_REQUEST_TIMEOUT_SECS))))
        .http_status_as_error(false)
        .tls_config(tls)
        .user_agent("Z-Notes/0.1 (AI assistant)")
        .build();
    ureq::Agent::new_with_config(config)
}

/// Global timeout for AI model requests (chat completions, summaries, model list).
const AI_REQUEST_TIMEOUT_SECS: u64 = 60;

fn http_agent() -> ureq::Agent {
    http_agent_with_timeout(Duration::from_secs(AI_REQUEST_TIMEOUT_SECS))
}

fn map_transport_error(error: ureq::Error) -> AiError {
    match error {
        ureq::Error::StatusCode(code) => AiError::Http {
            status: code,
            message: String::new(),
        },
        ureq::Error::Timeout(_) => AiError::Transport("请求超时，请检查网络或稍后重试".to_string()),
        ureq::Error::HostNotFound => AiError::Transport("找不到服务器主机名".to_string()),
        other => AiError::Transport(other.to_string()),
    }
}

/// Blocking HTTPS transport for OpenAI-compatible providers.
struct DesktopTransport;

impl ChatTransport for DesktopTransport {
    fn chat(
        &mut self,
        config: &AiConfig,
        body: &serde_json::Value,
        on_text: &mut dyn FnMut(&str),
        on_reasoning: &mut dyn FnMut(&str),
        is_cancelled: &dyn Fn() -> bool,
    ) -> Result<ChatResponse, AiError> {
        if is_cancelled() {
            return Err(AiError::Cancelled);
        }
        let agent = http_agent();
        let url = config.chat_completions_url();
        let mut request = agent
            .post(&url)
            .header("content-type", "application/json")
            .header("accept", "text/event-stream");
        let key = config.api_key.trim();
        if !key.is_empty() {
            request = request.header("authorization", format!("Bearer {key}"));
        }
        let payload = serde_json::to_vec(body)
            .map_err(|error| AiError::Protocol(format!("无法序列化请求：{error}")))?;
        let response = request
            .send(payload.as_slice())
            .map_err(map_transport_error)?;
        let status = response.status().as_u16();
        let content_type = response
            .headers()
            .get("content-type")
            .and_then(|value| value.to_str().ok())
            .unwrap_or("")
            .to_ascii_lowercase();
        let mut response = response;
        if status >= 400 {
            let text = response.body_mut().read_to_string().unwrap_or_default();
            let message = parse_error_body(&text);
            return Err(AiError::Http { status, message });
        }
        if content_type.contains("text/event-stream") {
            let reader = response.body_mut().as_reader();
            let mut reader = BufReader::new(reader);
            let mut accumulator = SseAccumulator::new();
            let mut line = String::new();
            loop {
                if is_cancelled() {
                    return Err(AiError::Cancelled);
                }
                line.clear();
                let read = reader
                    .read_line(&mut line)
                    .map_err(|error| AiError::Transport(error.to_string()))?;
                if read == 0 {
                    break;
                }
                let Some(data) = sse_data_from_line(&line) else {
                    continue;
                };
                match parse_sse_data(data) {
                    SseEvent::Done => break,
                    SseEvent::Ignore => {
                        if let Some(message) = sse_error_message(data) {
                            return Err(AiError::Http { status: 500, message });
                        }
                    }
                    SseEvent::Delta(delta) => {
                        let (text, reasoning) = accumulator.apply(delta);
                        if let Some(text) = text {
                            on_text(&text);
                        }
                        if let Some(reasoning) = reasoning {
                            on_reasoning(&reasoning);
                        }
                    }
                }
            }
            let response = accumulator.finish();
            if response.finish_reason.is_none()
                && response.content.is_empty()
                && response.reasoning.is_empty()
                && response.tool_calls.is_empty()
            {
                return Err(AiError::Protocol("AI 服务返回了空响应".to_string()));
            }
            return Ok(response);
        }
        if is_cancelled() {
            return Err(AiError::Cancelled);
        }
        let text = response
            .body_mut()
            .read_to_string()
            .map_err(|error| AiError::Transport(error.to_string()))?;
        if is_cancelled() {
            return Err(AiError::Cancelled);
        }
        let payload: serde_json::Value = serde_json::from_str(&text)
            .map_err(|_| AiError::Protocol(format!("AI 响应不是合法 JSON：{}", parse_error_body(&text))))?;
        let response = parse_chat_response(&payload).map_err(AiError::Protocol)?;
        if !response.content.is_empty() && response.tool_calls.is_empty() {
            on_text(&response.content);
        }
        if !response.reasoning.is_empty() {
            on_reasoning(&response.reasoning);
        }
        Ok(response)
    }

    fn list_models(&mut self, config: &AiConfig) -> Result<serde_json::Value, AiError> {
        let agent = http_agent();
        let url = config.models_url();
        let mut request = agent.get(&url).header("accept", "application/json");
        let key = config.api_key.trim();
        if !key.is_empty() {
            request = request.header("authorization", format!("Bearer {key}"));
        }
        let response = request.call().map_err(map_transport_error)?;
        let status = response.status().as_u16();
        let mut response = response;
        let text = response
            .body_mut()
            .read_to_string()
            .map_err(|error| AiError::Transport(error.to_string()))?;
        if status >= 400 {
            return Err(AiError::Http {
                status,
                message: parse_error_body(&text),
            });
        }
        serde_json::from_str::<serde_json::Value>(&text)
            .map_err(|error| AiError::Protocol(format!("模型列表不是合法 JSON：{error}")))
    }
}

/* -------------------------------------------------------------------------- */
/* Model listing                                                               */
/* -------------------------------------------------------------------------- */

/// Fetch the provider's model list. Never fails for an HTTP/network problem:
/// returns `fetched: false` plus a friendly notice (and DeepSeek's built-in
/// model list) so the user can still pick or type a model manually.
#[tauri::command]
pub async fn ai_list_models(
    state: State<'_, AppState>,
    input: AiModelsRequestDto,
) -> Result<AiModelsDto, AppError> {
    let root = vault_root(&state)?;
    let stored = {
        let _guard = preferences_lock().lock().unwrap_or_else(|error| error.into_inner());
        load_preferences(&root).ai
    };
    let mut config = stored.clone();
    if let Some(provider) = input.provider.as_deref().filter(|value| !value.trim().is_empty()) {
        config.provider = provider.trim().to_string();
    }
    if let Some(base_url) = input.base_url.as_deref().filter(|value| !value.trim().is_empty()) {
        config.base_url = base_url.trim().to_string();
    }
    if let Some(key) = input.api_key.as_deref().filter(|value| !value.trim().is_empty()) {
        config.api_key = key.trim().to_string();
    }
    config.normalize();
    if config.base_url.trim().is_empty() {
        return Ok(AiModelsDto {
            models: default_models_for_provider(&config.provider)
                .into_iter()
                .map(model_dto)
                .collect(),
            fetched: false,
            notice: Some("请先填写服务地址（Base URL），再获取模型列表。".to_string()),
        });
    }
    let provider = config.provider.clone();
    let result = tauri::async_runtime::spawn_blocking(move || {
        let mut transport = DesktopTransport;
        transport.list_models(&config)
    })
    .await
    .unwrap_or_else(|error| Err(AiError::Transport(error.to_string())));

    match result {
        Ok(payload) => {
            let models: Vec<AiModelDto> = parse_models_payload(&payload).into_iter().map(model_dto).collect();
            if models.is_empty() {
                Ok(AiModelsDto {
                    models: default_models_for_provider(&provider)
                        .into_iter()
                        .map(model_dto)
                        .collect(),
                    fetched: false,
                    notice: Some("该服务没有返回模型列表，可手动填写模型名称。".to_string()),
                })
            } else {
                Ok(AiModelsDto {
                    models,
                    fetched: true,
                    notice: None,
                })
            }
        }
        Err(error) => {
            let fallback: Vec<AiModelDto> = default_models_for_provider(&provider)
                .into_iter()
                .map(model_dto)
                .collect();
            let notice = if fallback.is_empty() {
                format!("无法获取模型列表：{error}。可手动填写模型名称与上下文长度。")
            } else {
                format!("无法获取模型列表（{error}），已显示内置推荐模型，可手动填写模型名。")
            };
            Ok(AiModelsDto {
                models: fallback,
                fetched: false,
                notice: Some(notice),
            })
        }
    }
}

fn model_dto(model: znotes_core::ai::ModelInfo) -> AiModelDto {
    AiModelDto {
        id: model.id,
        owned_by: model.owned_by,
        context_length: model.context_length,
        supports_images: model.supports_images,
        capability_source: model.capability_source,
    }
}

/* -------------------------------------------------------------------------- */
/* Chat (background agent loop with streaming events)                          */
/* -------------------------------------------------------------------------- */

fn request_registry() -> &'static Mutex<HashMap<String, Arc<AtomicBool>>> {
    static REGISTRY: OnceLock<Mutex<HashMap<String, Arc<AtomicBool>>>> = OnceLock::new();
    REGISTRY.get_or_init(|| Mutex::new(HashMap::new()))
}

fn event_payload(request_id: &str, session_id: &str, event: &AgentEvent) -> serde_json::Value {
    let mut value = serde_json::to_value(event).unwrap_or_else(|_| serde_json::json!({}));
    if let serde_json::Value::Object(map) = &mut value {
        map.insert("request_id".to_string(), serde_json::json!(request_id));
        map.insert("session_id".to_string(), serde_json::json!(session_id));
    }
    value
}

/* -------------------------------------------------------------------------- */
/* Frontend sandbox bridge (run_javascript / fetch proxy / JS note tools)      */
/* -------------------------------------------------------------------------- */

/// Maximum body size accepted from the sandbox HTTP proxy.
pub const MAX_SANDBOX_FETCH_BYTES: usize = 512 * 1024;
/// Maximum characters kept from a JS stdout / return value sent to the model.
pub const MAX_JS_OUTPUT_CHARS: usize = 20_000;

fn js_result_registry() -> &'static Mutex<HashMap<String, mpsc::Sender<AiJsResultDto>>> {
    static REGISTRY: OnceLock<Mutex<HashMap<String, mpsc::Sender<AiJsResultDto>>>> = OnceLock::new();
    REGISTRY.get_or_init(|| Mutex::new(HashMap::new()))
}

fn next_js_id() -> String {
    static COUNTER: AtomicU64 = AtomicU64::new(1);
    format!("js-{}-{}", std::process::id(), COUNTER.fetch_add(1, Ordering::Relaxed))
}

fn truncate_chars(text: &str, limit: usize) -> (String, bool) {
    if text.chars().count() <= limit {
        return (text.to_string(), false);
    }
    (text.chars().take(limit).collect(), true)
}

fn javascript_failure(message: impl Into<String>, stdout: Option<String>, value: Option<String>) -> ToolExecution {
    let message = message.into();
    let value = value.unwrap_or_default();
    let stdout = stdout.unwrap_or_default();
    ToolExecution {
        ok: false,
        content: serde_json::json!({
            "ok": false,
            "error": message,
            "stdout": truncate_chars(&stdout, MAX_JS_OUTPUT_CHARS).0,
            "value": truncate_chars(&value, MAX_JS_OUTPUT_CHARS).0,
        })
        .to_string(),
        summary: format!("执行代码失败：{}", truncate_chars(&message, 120).0),
        mutated: false,
        note_id: None,
        created_note_id: None,
        note_ids: Vec::new(),
        images: Vec::new(),
    }
}

fn summarize_js_value(value: &str) -> String {
    let flat = value.replace(['\r', '\n'], " ");
    truncate_chars(flat.trim(), 60).0
}

/// Run one `run_javascript` tool call by asking the frontend to execute the
/// code inside its sandbox and waiting for the result (with cancel/timeout).
fn run_javascript_via_frontend(
    app: &AppHandle,
    request_id: &str,
    session_id: &str,
    arguments: &str,
    cancel: &Arc<AtomicBool>,
) -> ToolExecution {
    let args: serde_json::Value = if arguments.trim().is_empty() {
        serde_json::json!({})
    } else {
        match serde_json::from_str::<serde_json::Value>(arguments) {
            Ok(value) if value.is_object() => value,
            Ok(_) => return javascript_failure("工具参数必须是 JSON 对象", None, None),
            Err(error) => return javascript_failure(format!("工具参数不是合法 JSON：{error}"), None, None),
        }
    };
    let Some(code) = args.get("code").and_then(|value| value.as_str()) else {
        return javascript_failure("缺少 code", None, None);
    };
    let js_id = next_js_id();
    let (tx, rx) = mpsc::channel::<AiJsResultDto>();
    {
        let mut registry = js_result_registry()
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        registry.insert(js_id.clone(), tx);
    }
    let payload = serde_json::json!({
        "request_id": request_id,
        "session_id": session_id,
        "kind": "js_request",
        "js_id": js_id,
        "code": code,
        "timeout_ms": 10_000,
    });
    let _ = app.emit(AI_EVENT, payload);

    let deadline = Instant::now() + Duration::from_secs(15);
    let result = loop {
        match rx.recv_timeout(Duration::from_millis(50)) {
            Ok(result) => break Ok(result),
            Err(mpsc::RecvTimeoutError::Timeout) => {
                if cancel.load(Ordering::Relaxed) {
                    break Err("已取消");
                }
                if Instant::now() >= deadline {
                    break Err("沙箱响应超时（前端未响应或代码执行超时）");
                }
            }
            Err(mpsc::RecvTimeoutError::Disconnected) => break Err("沙箱通道已断开"),
        }
    };
    {
        let mut registry = js_result_registry()
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        registry.remove(&js_id);
    }
    let result = match result {
        Ok(result) => result,
        Err(message) => return javascript_failure(message, None, None),
    };
    let ok = result.ok;
    let mut note_ids: Vec<i64> = Vec::new();
    let mut seen = std::collections::HashSet::new();
    for id in result.note_ids {
        let id = i64::from(id);
        if seen.insert(id) {
            note_ids.push(id);
        }
    }
    let (value, value_truncated) = truncate_chars(result.value.as_deref().unwrap_or(""), MAX_JS_OUTPUT_CHARS);
    let (stdout, stdout_truncated) = truncate_chars(result.stdout.as_deref().unwrap_or(""), MAX_JS_OUTPUT_CHARS);
    let error = result.error.unwrap_or_default();
    let mutated = result.mutated || !note_ids.is_empty();
    if !ok {
        let truncated = error.chars().count() > 4000;
        let message = if truncated {
            format!("{}…（已截断）", truncate_chars(&error, 4000).0)
        } else {
            error
        };
        return ToolExecution {
            ok: false,
            content: serde_json::json!({
                "ok": false,
                "error": message,
                "stdout": stdout,
                "value": value,
                "truncated": value_truncated || stdout_truncated,
                "note_ids": note_ids,
            })
            .to_string(),
            summary: format!("执行代码失败：{}", truncate_chars(&message, 120).0),
            mutated,
            note_id: note_ids.first().copied(),
            created_note_id: None,
            note_ids,
            images: Vec::new(),
        };
    }
    let summary = if !value.is_empty() && value != "undefined" {
        format!("执行代码：返回 {}", summarize_js_value(&value))
    } else if !stdout.is_empty() {
        format!("执行代码（输出 {} 行）", stdout.lines().count())
    } else {
        "执行代码（完成）".to_string()
    };
    ToolExecution {
        ok: true,
        content: serde_json::json!({
            "ok": true,
            "value": value,
            "stdout": stdout,
            "truncated": value_truncated || stdout_truncated,
            "note_ids": note_ids,
        })
        .to_string(),
        summary,
        mutated,
        note_id: note_ids.first().copied(),
        created_note_id: None,
        note_ids,
        images: Vec::new(),
    }
}

/// Receive the sandbox execution result from the frontend.
#[tauri::command]
pub fn ai_js_result(js_id: String, result: AiJsResultDto) -> bool {
    let sender = {
        let registry = js_result_registry()
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        registry.get(&js_id).cloned()
    };
    match sender {
        Some(sender) => sender.send(result).is_ok(),
        None => false,
    }
}

/// Execute one Rust note tool on behalf of sandboxed JavaScript (`notes.*`).
#[tauri::command]
pub fn ai_note_tool(
    state: State<'_, AppState>,
    name: String,
    arguments: String,
) -> Result<AiToolResultDto, AppError> {
    let vault = state
        .vault()
        .ok_or_else(|| AppError::new(ErrorCode::InvalidQuery, "尚未打开笔记库"))?;
    let db_path = vault.db_path.to_string_lossy().into_owned();
    let conn = open_db(&db_path)
        .map_err(|error| AppError::with_detail(ErrorCode::Internal, "无法打开笔记库数据库", error.to_string()))?;
    Ok(AiToolResultDto::from(execute_tool(&conn, &name, &arguments)))
}

/// Desktop HTTP(S) proxy for sandboxed `fetch` (bypasses WebView CORS).
///
/// Only `http://` / `https://` URLs are allowed; responses are capped at
/// [`MAX_SANDBOX_FETCH_BYTES`] and requests time out (1–30 s, default 15 s).
#[tauri::command]
pub async fn ai_fetch(
    url: String,
    method: Option<String>,
    headers: Option<BTreeMap<String, String>>,
    body: Option<String>,
    timeout_ms: Option<u32>,
) -> Result<AiFetchResponseDto, AppError> {
    let url = url.trim().to_string();
    let lower = url.to_ascii_lowercase();
    if !(lower.starts_with("http://") || lower.starts_with("https://")) {
        return Err(AppError::new(
            ErrorCode::InvalidQuery,
            "沙箱 fetch 只允许 http:// 或 https:// 地址",
        ));
    }
    let method = method
        .unwrap_or_else(|| "GET".to_string())
        .trim()
        .to_ascii_uppercase();
    if method.is_empty()
        || !method
            .chars()
            .all(|ch| ch.is_ascii_uppercase() || ch == '-' || ch == '_')
    {
        return Err(AppError::new(ErrorCode::InvalidQuery, "无效的 HTTP 方法"));
    }
    let timeout = Duration::from_millis(u64::from(timeout_ms.unwrap_or(15_000).clamp(1_000, 30_000)));
    tauri::async_runtime::spawn_blocking(move || -> Result<AiFetchResponseDto, AppError> {
        let agent = http_agent_with_timeout(timeout);
        let mut builder = ureq::http::Request::builder()
            .method(method.as_str())
            .uri(url.as_str());
        if let Some(header_map) = headers {
            for (name, value) in header_map.into_iter().take(40) {
                if name.trim().is_empty() {
                    continue;
                }
                builder = builder.header(name.trim(), value);
            }
        }
        let bytes = body.unwrap_or_default().into_bytes();
        let request = builder
            .body(bytes)
            .map_err(|error| AppError::new(ErrorCode::InvalidQuery, format!("无法构造请求：{error}")))?;
        let mut response = agent.run(request).map_err(|error| match error {
            ureq::Error::Timeout(_) => AppError::new(ErrorCode::Io, "请求超时"),
            ureq::Error::HostNotFound => AppError::new(ErrorCode::Io, "找不到服务器主机名"),
            other => AppError::new(ErrorCode::Io, format!("无法连接目标地址：{other}")),
        })?;
        let status = u32::from(response.status().as_u16());
        let mut out_headers = BTreeMap::new();
        for (name, value) in response.headers().iter().take(60) {
            if let Ok(text) = value.to_str() {
                out_headers
                    .entry(name.as_str().to_ascii_lowercase())
                    .or_insert_with(|| text.to_string());
            }
        }
        let reader = response.body_mut().as_reader();
        let mut buf = Vec::new();
        reader
            .take(MAX_SANDBOX_FETCH_BYTES as u64 + 1)
            .read_to_end(&mut buf)
            .map_err(|error| AppError::new(ErrorCode::Io, format!("读取响应失败：{error}")))?;
        let truncated = buf.len() > MAX_SANDBOX_FETCH_BYTES;
        if truncated {
            buf.truncate(MAX_SANDBOX_FETCH_BYTES);
        }
        let text = String::from_utf8_lossy(&buf).to_string();
        Ok(AiFetchResponseDto {
            status,
            ok: (200..300).contains(&status),
            headers: out_headers,
            body: text,
            truncated,
        })
    })
    .await
    .map_err(|error| AppError::with_detail(ErrorCode::Internal, "请求失败", error.to_string()))?
}

/// Maximum images accepted across one chat request.
pub const MAX_CHAT_IMAGES_PER_REQUEST: usize = 8;

/// Validate every image attached to a chat request.
pub fn validate_chat_images(messages: &[AiChatMessageDto]) -> Result<(), String> {
    let mut total = 0usize;
    for message in messages {
        if message.images.len() > MAX_IMAGES_PER_MESSAGE {
            return Err(format!("单条消息最多只能包含 {MAX_IMAGES_PER_MESSAGE} 张图片"));
        }
        total += message.images.len();
        if total > MAX_CHAT_IMAGES_PER_REQUEST {
            return Err(format!(
                "一次对话最多只能包含 {MAX_CHAT_IMAGES_PER_REQUEST} 张图片，请新开对话后重试"
            ));
        }
        for image in &message.images {
            validate_image_data_url(&image.data_url)?;
        }
    }
    Ok(())
}

/// Convert frontend chat DTOs into core messages (including image data URLs).
pub fn history_from_dto(messages: &[AiChatMessageDto]) -> Vec<ChatMessage> {
    messages
        .iter()
        .map(|message| ChatMessage {
            role: message.role.clone(),
            content: Some(message.content.clone()),
            images: message
                .images
                .iter()
                .map(|image| image.data_url.trim().to_string())
                .filter(|url| !url.is_empty())
                .collect(),
            ..ChatMessage::default()
        })
        .collect()
}

/// Limits for the one-shot conversation summary used by auto-compaction.
pub const MAX_SUMMARY_INPUT_CHARS: usize = 120_000;
pub const DEFAULT_SUMMARY_MAX_CHARS: u32 = 1200;
pub const MIN_SUMMARY_MAX_CHARS: u32 = 200;
pub const MAX_SUMMARY_MAX_CHARS: u32 = 4000;

/// System prompt for the standalone summary request (no tools, no tool loop).
pub fn summary_system_prompt(max_chars: u32) -> String {
    format!(
        "你是一个对话压缩助手。请把用户提供的旧对话记录压缩成一段简洁、信息完整的摘要，用于替代原对话继续后续交流。\n\
要求：\n\
1. 保留用户的目标、关键事实、已确认的结论与决定、未完成事项与待办、重要的笔记标题与 id、文件路径、数值、代码要点和工具调用结果。\n\
2. 忽略寒暄与重复内容，不要编造原文没有的信息。\n\
3. 按主题或时间顺序分点组织，尽量控制在 {max_chars} 字以内。\n\
4. 只输出摘要正文，不要添加多余说明或 Markdown 代码围栏。"
    )
}

/// Summarise an old slice of the conversation with a single non-tool model
/// call (used by the AI panel's automatic context compaction).
#[tauri::command]
pub async fn ai_summarize(
    state: State<'_, AppState>,
    request: AiSummarizeRequestDto,
) -> Result<AiSummarizeResultDto, AppError> {
    let request_id = request.request_id.trim().to_string();
    if request_id.is_empty() {
        return Err(AppError::new(ErrorCode::InvalidQuery, "缺少请求标识"));
    }
    let text = request.text.trim().to_string();
    if text.is_empty() {
        return Err(AppError::new(ErrorCode::InvalidQuery, "要压缩的对话内容为空"));
    }
    if text.chars().count() > MAX_SUMMARY_INPUT_CHARS {
        return Err(AppError::new(ErrorCode::InvalidQuery, "要压缩的对话内容过长"));
    }
    let vault = state
        .vault()
        .ok_or_else(|| AppError::new(ErrorCode::InvalidQuery, "尚未打开笔记库"))?;
    let db_path = vault.db_path.to_string_lossy().into_owned();
    let vault_path = vault.vault_path.clone();
    let max_chars = request
        .max_chars
        .unwrap_or(DEFAULT_SUMMARY_MAX_CHARS)
        .clamp(MIN_SUMMARY_MAX_CHARS, MAX_SUMMARY_MAX_CHARS);
    let cancel_flag = Arc::new(AtomicBool::new(false));
    {
        let mut registry = request_registry()
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        if let Some(previous) = registry.insert(request_id.clone(), cancel_flag.clone()) {
            previous.store(true, Ordering::Relaxed);
        }
    }
    let thread_request_id = request_id.clone();
    let usage_session_id = request_id.clone();
    let thread_cancel = Arc::clone(&cancel_flag);
    let result = tauri::async_runtime::spawn_blocking(move || -> Result<AiSummarizeResultDto, AiError> {
        let config = {
            let _guard = preferences_lock().lock().unwrap_or_else(|error| error.into_inner());
            load_preferences(&vault_path).ai
        };
        let messages = vec![
            ChatMessage::system(summary_system_prompt(max_chars)),
            ChatMessage::user(format!("请压缩以下旧对话记录：\n\n{text}")),
        ];
        let body = znotes_core::ai::build_chat_body(&config, &messages, None, false);
        let mut transport = DesktopTransport;
        let response = transport.chat(
            &config,
            &body,
            &mut |_| {},
            &mut |_| {},
            &|| thread_cancel.load(Ordering::Relaxed),
        )?;
        let summary = response.content.trim().to_string();
        if summary.is_empty() {
            return Err(AiError::Protocol("摘要服务返回了空内容".to_string()));
        }
        let usage = response.usage.normalized();
        if usage.total_tokens > 0 {
            if let Ok(conn) = open_db(&db_path) {
                let model = response
                    .model
                    .clone()
                    .filter(|name| !name.trim().is_empty())
                    .unwrap_or_else(|| config.model.clone());
                let _ = record_usage(
                    &conn,
                    &UsageRecord {
                        created_at_ms: usage_now_ms(),
                        provider: config.provider.clone(),
                        model,
                        request_kind: "summary".to_string(),
                        session_id: Some(usage_session_id),
                        prompt_tokens: usage.prompt_tokens,
                        completion_tokens: usage.completion_tokens,
                        total_tokens: usage.total_tokens,
                    },
                );
            }
        }
        Ok(AiSummarizeResultDto { summary })
    })
    .await
    .unwrap_or_else(|error| Err(AiError::Transport(error.to_string())));
    {
        let mut registry = request_registry()
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        if registry
            .get(&thread_request_id)
            .is_some_and(|flag| Arc::ptr_eq(flag, &cancel_flag))
        {
            registry.remove(&thread_request_id);
        }
    }
    match result {
        Ok(value) => Ok(value),
        Err(AiError::Cancelled) => Err(AppError::new(ErrorCode::InvalidQuery, "已取消压缩")),
        Err(error) => Err(AppError::new(ErrorCode::Internal, error.to_string())),
    }
}

/// Start one assistant turn. Returns immediately; streamed text, tool cards,
/// usage and completion arrive on `ai:event`.
#[tauri::command]
pub fn ai_chat(
    app: AppHandle,
    state: State<'_, AppState>,
    request: AiChatRequestDto,
) -> Result<AiChatStartedDto, AppError> {
    if request.request_id.trim().is_empty() {
        return Err(AppError::new(ErrorCode::InvalidQuery, "缺少请求标识"));
    }
    validate_chat_images(&request.messages)
        .map_err(|message| AppError::new(ErrorCode::InvalidQuery, message))?;
    let vault = state
        .vault()
        .ok_or_else(|| AppError::new(ErrorCode::InvalidQuery, "尚未打开笔记库"))?;
    let db_path = vault.db_path.to_string_lossy().into_owned();
    let vault_path = vault.vault_path.clone();
    let request_id = request.request_id.clone();
    let session_id = request.session_id.clone();
    let cancel_flag = Arc::new(AtomicBool::new(false));
    {
        let mut registry = request_registry()
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        if let Some(previous) = registry.insert(request_id.clone(), cancel_flag.clone()) {
            previous.store(true, Ordering::Relaxed);
        }
    }
    let thread_request_id = request_id.clone();
    let thread_session_id = session_id.clone();
    std::thread::spawn(move || {
        let emit_event = |event: &AgentEvent| {
            let payload = event_payload(&thread_request_id, &thread_session_id, event);
            let _ = app.emit(AI_EVENT, payload);
        };
        let config = {
            let _guard = preferences_lock().lock().unwrap_or_else(|error| error.into_inner());
            load_preferences(&vault_path).ai
        };
        let outcome: Result<(), AiError> = (|| {
            let conn = open_db(&db_path)
                .map_err(|error| AiError::Transport(format!("无法打开笔记库：{error}")))?;
            let history: Vec<ChatMessage> = history_from_dto(&request.messages);
            let options = AgentOptions {
                max_steps: znotes_core::ai::agent::MAX_AGENT_STEPS,
                current_note: request.note_context.map(|context| NoteContext {
                    note_id: context.note_id.map(i64::from),
                    title: context.title,
                    markdown: context.markdown,
                }),
                ..AgentOptions::default()
            };
            let mut transport = DesktopTransport;
            let provider = config.provider.clone();
            let session_for_usage = thread_session_id.clone();
            let outcome = {
                let mut emit = |event: AgentEvent| {
                    if let AgentEvent::Usage {
                        step,
                        model,
                        prompt_tokens,
                        completion_tokens,
                        total_tokens,
                    } = &event
                    {
                        let _ = step;
                        let _ = record_usage(
                            &conn,
                            &UsageRecord {
                                created_at_ms: usage_now_ms(),
                                provider: provider.clone(),
                                model: model.clone(),
                                request_kind: "chat".to_string(),
                                session_id: Some(session_for_usage.clone()),
                                prompt_tokens: *prompt_tokens,
                                completion_tokens: *completion_tokens,
                                total_tokens: *total_tokens,
                            },
                        );
                    }
                    emit_event(&event);
                };
                let allow_images = config.supports_images;
                let mut runner = |name: &str, arguments: &str| -> ToolExecution {
                    if name == "run_javascript" {
                        run_javascript_via_frontend(
                            &app,
                            &thread_request_id,
                            &thread_session_id,
                            arguments,
                            &cancel_flag,
                        )
                    } else {
                        execute_tool_with_options(&conn, name, arguments, allow_images)
                    }
                };
                run_agent_with_runner(
                    &conn,
                    &mut transport,
                    &config,
                    &history,
                    &options,
                    &mut emit,
                    &|| cancel_flag.load(Ordering::Relaxed),
                    &mut runner,
                )
            };
            match outcome {
                Ok(_) => Ok(()),
                Err(AiError::Cancelled) => {
                    emit_event(&AgentEvent::Cancelled);
                    Ok(())
                }
                Err(error) => {
                    emit_event(&AgentEvent::Error {
                        message: error.to_string(),
                    });
                    Ok(())
                }
            }
        })();
        if let Err(error) = outcome {
            emit_event(&AgentEvent::Error {
                message: error.to_string(),
            });
        }
        let mut registry = request_registry()
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        registry.remove(&thread_request_id);
    });
    Ok(AiChatStartedDto { request_id })
}

/// Ask a running chat turn to stop at the next safe point.
#[tauri::command]
pub fn ai_cancel(request_id: String) -> bool {
    let registry = request_registry()
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    match registry.get(&request_id) {
        Some(flag) => {
            flag.store(true, Ordering::Relaxed);
            true
        }
        None => false,
    }
}

/* -------------------------------------------------------------------------- */
/* Usage summary                                                               */
/* -------------------------------------------------------------------------- */

/// Aggregated AI usage for the last `days` UTC days.
#[tauri::command]
pub fn ai_usage_summary(
    state: State<'_, AppState>,
    days: u32,
) -> Result<AiUsageSummaryDto, AppError> {
    let vault = state
        .vault()
        .ok_or_else(|| AppError::new(ErrorCode::InvalidQuery, "尚未打开笔记库"))?;
    let db_path = vault.db_path.to_string_lossy().into_owned();
    let conn = open_db(&db_path)
        .map_err(|error| AppError::with_detail(ErrorCode::Internal, "无法打开笔记库数据库", error.to_string()))?;
    let summary = usage_summary(&conn, days, now_ms())
        .map_err(|error| AppError::with_detail(ErrorCode::Internal, "无法读取 AI 用量", error.to_string()))?;
    Ok(AiUsageSummaryDto {
        days: summary.days,
        start_date: summary.start_date,
        end_date: summary.end_date,
        totals: AiUsageTotalsDto {
            requests: summary.totals.requests,
            prompt_tokens: summary.totals.prompt_tokens,
            completion_tokens: summary.totals.completion_tokens,
            total_tokens: summary.totals.total_tokens,
        },
        daily: summary
            .daily
            .into_iter()
            .map(|entry| AiUsageDailyDto {
                date: entry.date,
                requests: entry.requests,
                prompt_tokens: entry.prompt_tokens,
                completion_tokens: entry.completion_tokens,
                total_tokens: entry.total_tokens,
            })
            .collect(),
        by_model: summary
            .by_model
            .into_iter()
            .map(|entry| AiUsageModelDto {
                provider: entry.provider,
                model: entry.model,
                requests: entry.requests,
                prompt_tokens: entry.prompt_tokens,
                completion_tokens: entry.completion_tokens,
                total_tokens: entry.total_tokens,
            })
            .collect(),
    })
}

/// Helper for `vault_sync` and tests: the preferences file path for a vault.
pub(crate) fn preferences_root_for_db(db_path: &str) -> PathBuf {
    znotes_core::recovery::vault_root_for_db(db_path)
}

/// Helper for `vault_sync`: apply a snapshot's preferences locally when
/// present and newer (or when no local file exists yet). Returns true when the
/// local file changed.
pub(crate) fn apply_snapshot_preferences(
    db_path: &str,
    incoming: Option<&Preferences>,
) -> bool {
    let Some(incoming) = incoming else {
        return false;
    };
    let root = preferences_root_for_db(db_path);
    let _guard = preferences_lock().lock().unwrap_or_else(|error| error.into_inner());
    let path = znotes_core::ai::preferences_path(&root);
    let current = if path.exists() {
        Some(load_preferences(&root))
    } else {
        None
    };
    let merged = znotes_core::ai::merge_preferences(Some(&incoming.clone().normalized()), current.as_ref());
    let Some(merged) = merged else {
        return false;
    };
    if current.as_ref() == Some(&merged) {
        return false;
    }
    save_preferences(&root, &merged).is_ok()
}

/// Load the vault preferences for snapshot export.
pub(crate) fn preferences_for_export(db_path: &str) -> Preferences {
    let root = preferences_root_for_db(db_path);
    let _guard = preferences_lock().lock().unwrap_or_else(|error| error.into_inner());
    load_preferences(&root)
}

/// Save preferences for tests / internal callers.
#[allow(dead_code)]
pub(crate) fn save_preferences_for_db(db_path: &str, prefs: &Preferences) -> Result<(), AppError> {
    let root = preferences_root_for_db(db_path);
    let _guard = preferences_lock().lock().unwrap_or_else(|error| error.into_inner());
    save_preferences(&root, prefs).map_err(|error| io_error("无法保存偏好设置", error))
}

/// Path helper exposed for tests.
#[allow(dead_code)]
pub(crate) fn preferences_file_for_root(root: &Path) -> PathBuf {
    znotes_core::ai::preferences_path(root)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};
    use std::net::TcpListener;

    fn find_subslice(haystack: &[u8], needle: &[u8]) -> Option<usize> {
        haystack.windows(needle.len()).position(|window| window == needle)
    }

    fn spawn_http_stub(
        responses: Vec<(u16, &'static str, String)>,
    ) -> (u16, std::thread::JoinHandle<Vec<String>>) {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind stub");
        let port = listener.local_addr().expect("addr").port();
        let handle = std::thread::spawn(move || {
            let mut seen = Vec::new();
            for (status, content_type, body) in responses {
                let Ok((mut stream, _)) = listener.accept() else {
                    break;
                };
                let mut buf = Vec::new();
                let mut chunk = [0u8; 2048];
                loop {
                    let n = stream.read(&mut chunk).unwrap_or(0);
                    if n == 0 {
                        break;
                    }
                    buf.extend_from_slice(&chunk[..n]);
                    if let Some(pos) = find_subslice(&buf, b"\r\n\r\n") {
                        let headers = String::from_utf8_lossy(&buf[..pos]).to_string();
                        let length = headers
                            .lines()
                            .find_map(|line| {
                                let lower = line.to_ascii_lowercase();
                                lower
                                    .strip_prefix("content-length:")
                                    .and_then(|value| value.trim().parse::<usize>().ok())
                            })
                            .unwrap_or(0);
                        while buf.len() < pos + 4 + length {
                            let n = stream.read(&mut chunk).unwrap_or(0);
                            if n == 0 {
                                break;
                            }
                            buf.extend_from_slice(&chunk[..n]);
                        }
                        break;
                    }
                }
                seen.push(String::from_utf8_lossy(&buf).to_string());
                let reason = if status == 200 { "OK" } else { "Error" };
                let response = format!(
                    "HTTP/1.1 {status} {reason}\r\ncontent-type: {content_type}\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = stream.write_all(response.as_bytes());
                let _ = stream.flush();
            }
            seen
        });
        (port, handle)
    }

    #[test]
    fn event_payload_merges_request_and_session_ids_into_the_agent_event() {
        let payload = event_payload(
            "req-1",
            "sess-1",
            &AgentEvent::TextDelta {
                text: "你好".into(),
            },
        );
        assert_eq!(payload["kind"], "text_delta");
        assert_eq!(payload["text"], "你好");
        assert_eq!(payload["request_id"], "req-1");
        assert_eq!(payload["session_id"], "sess-1");
        let cancelled = event_payload("req-2", "sess-2", &AgentEvent::Cancelled);
        assert_eq!(cancelled["kind"], "cancelled");
        assert_eq!(cancelled["request_id"], "req-2");
    }

    #[test]
    fn apply_snapshot_preferences_merges_by_updated_at_and_keeps_the_api_key() {
        let root = std::env::temp_dir().join(format!(
            "znotes-ai-prefs-{}-{}",
            std::process::id(),
            now_ms()
        ));
        std::fs::create_dir_all(root.join(".znotes")).expect("create temp dir");
        let db_path = root.join(".znotes").join("index.db").to_string_lossy().into_owned();
        let local = Preferences {
            theme: Some("light".into()),
            ai: AiConfig {
                api_key: "sk-local".into(),
                ..AiConfig::default()
            },
            updated_at: "2026-12-19T00:00:00.000Z".into(),
            ..Preferences::default()
        };
        save_preferences_for_db(&db_path, &local).expect("save local");

        // Older incoming snapshot: local stays.
        let mut older = local.clone();
        older.theme = Some("dark".into());
        older.updated_at = "2026-12-18T00:00:00.000Z".into();
        assert!(!apply_snapshot_preferences(&db_path, Some(&older)));
        assert_eq!(load_preferences(&root).theme.as_deref(), Some("light"));

        // Newer incoming snapshot without a key: takes over but keeps the key.
        let mut newer = Preferences {
            theme: Some("dark".into()),
            editor: EditorPreferences {
                autosave_delay_ms: 900,
                snapshot_interval_ms: 9000,
                first_line_indent: true,
            },
            ai: AiConfig {
                model: "deepseek-reasoner".into(),
                ..AiConfig::default()
            },
            updated_at: "2026-12-20T00:00:00.000Z".into(),
        };
        assert!(apply_snapshot_preferences(&db_path, Some(&newer)));
        let applied = load_preferences(&root);
        assert_eq!(applied.theme.as_deref(), Some("dark"));
        assert_eq!(applied.editor.autosave_delay_ms, 900);
        assert_eq!(applied.ai.model, "deepseek-reasoner");
        assert_eq!(applied.ai.api_key, "sk-local");

        // Applying the same document again is a no-op.
        assert!(!apply_snapshot_preferences(&db_path, Some(&newer)));
        // No preferences in the snapshot leaves the file untouched.
        newer.updated_at = "2026-12-21T00:00:00.000Z".into();
        assert!(!apply_snapshot_preferences(&db_path, None));
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn http_transport_streams_chat_completions_and_lists_models() {
        let sse = [
            r#"data: {"model":"deepseek-chat","choices":[{"delta":{"content":"你好"}}]}"#,
            "",
            r#"data: {"choices":[{"delta":{"reasoning_content":"想一想"}}]}"#,
            "",
            r#"data: {"choices":[{"delta":{"content":"！"}}]}"#,
            "",
            r#"data: {"choices":[{"delta":{},"finish_reason":"stop"}]}"#,
            "",
            r#"data: {"choices":[],"usage":{"prompt_tokens":12,"completion_tokens":3,"total_tokens":15}}"#,
            "",
            "data: [DONE]",
            "",
        ]
        .join("\n");
        let models = r#"{"object":"list","data":[{"id":"deepseek-chat","owned_by":"deepseek"},{"id":"gpt-4o","owned_by":"openai"}]}"#;
        let (port, handle) = spawn_http_stub(vec![
            (200, "text/event-stream", sse),
            (200, "application/json", models.to_string()),
        ]);
        let config = AiConfig {
            provider: "custom".into(),
            base_url: format!("http://127.0.0.1:{port}/v1"),
            api_key: "sk-test".into(),
            model: "deepseek-chat".into(),
            ..AiConfig::default()
        }
        .normalized();
        let mut transport = DesktopTransport;
        let body = serde_json::json!({ "model": "deepseek-chat", "messages": [], "stream": true });
        let mut text = String::new();
        let mut reasoning = String::new();
        let response = transport
            .chat(
                &config,
                &body,
                &mut |delta| text.push_str(delta),
                &mut |delta| reasoning.push_str(delta),
                &|| false,
            )
            .expect("chat over http");
        assert_eq!(text, "你好！");
        assert_eq!(reasoning, "想一想");
        assert_eq!(response.content, "你好！");
        assert_eq!(response.reasoning, "想一想");
        assert_eq!(response.usage.total_tokens, 15);
        assert_eq!(response.finish_reason.as_deref(), Some("stop"));

        let payload = transport.list_models(&config).expect("models over http");
        let models = parse_models_payload(&payload);
        assert_eq!(models.len(), 2);
        assert!(models.iter().any(|model| model.id == "gpt-4o" && model.supports_images));

        let seen = handle.join().expect("stub join");
        assert_eq!(seen.len(), 2);
        assert!(seen[0].starts_with("POST /v1/chat/completions HTTP/1.1"));
        assert!(seen[0].to_ascii_lowercase().contains("authorization: bearer sk-test"));
        assert!(seen[1].starts_with("GET /v1/models HTTP/1.1"));
    }

    #[test]
    fn chat_message_dto_parses_images_and_validation_rejects_bad_payloads() {
        let request: AiChatRequestDto = serde_json::from_value(serde_json::json!({
            "request_id": "req-1",
            "session_id": "sess-1",
            "messages": [
                { "role": "user", "content": "看图", "images": [{ "data_url": "data:image/png;base64,iVBORw0KGgo=" }] },
                { "role": "assistant", "content": "好的" }
            ],
            "note_context": null
        }))
        .expect("request with images deserializes");
        assert_eq!(request.messages[0].images.len(), 1);
        assert_eq!(request.messages[0].images[0].data_url, "data:image/png;base64,iVBORw0KGgo=");
        assert!(request.messages[1].images.is_empty());
        validate_chat_images(&request.messages).expect("valid image passes");

        let history = history_from_dto(&request.messages);
        assert_eq!(history.len(), 2);
        assert_eq!(history[0].images, vec!["data:image/png;base64,iVBORw0KGgo=".to_string()]);
        assert!(history[1].images.is_empty());
        assert_eq!(history[0].content.as_deref(), Some("看图"));

        // Unsupported MIME / malformed payloads are rejected with a clear message.
        let bad = vec![AiChatMessageDto {
            role: "user".into(),
            content: "看图".into(),
            images: vec![AiChatImageDto { data_url: "data:image/svg+xml;base64,PHN2Zz4=".into() }],
        }];
        assert!(validate_chat_images(&bad).unwrap_err().contains("只支持"));

        // Per-message image limit.
        let too_many = vec![AiChatMessageDto {
            role: "user".into(),
            content: "看图".into(),
            images: (0..5)
                .map(|_| AiChatImageDto { data_url: "data:image/png;base64,iVBORw0KGgo=".into() })
                .collect(),
        }];
        assert!(validate_chat_images(&too_many).unwrap_err().contains("最多"));

        // Total image limit across history.
        let too_many_total: Vec<AiChatMessageDto> = (0..3)
            .map(|_| AiChatMessageDto {
                role: "user".into(),
                content: String::new(),
                images: (0..3)
                    .map(|_| AiChatImageDto { data_url: "data:image/png;base64,iVBORw0KGgo=".into() })
                    .collect(),
            })
            .collect();
        assert!(validate_chat_images(&too_many_total).unwrap_err().contains("一次对话"));

        // A request without images still serializes with an empty images array.
        let plain: AiChatRequestDto = serde_json::from_value(serde_json::json!({
            "request_id": "req-2", "session_id": "s", "messages": [{ "role": "user", "content": "hi" }]
        }))
        .unwrap();
        assert!(plain.messages[0].images.is_empty());
    }

    #[test]
    fn summary_prompt_and_non_streaming_transport_return_summary_content() {
        assert!(summary_system_prompt(500).contains("500 字"));
        let json = r#"{"model":"gpt-4o","choices":[{"message":{"role":"assistant","content":"  早期摘要  "}}],"usage":{"prompt_tokens":12,"completion_tokens":4,"total_tokens":16}}"#;
        let (port, handle) = spawn_http_stub(vec![(200, "application/json", json.to_string())]);
        let config = AiConfig {
            provider: "custom".into(),
            base_url: format!("http://127.0.0.1:{port}/v1"),
            api_key: "sk-test".into(),
            model: "gpt-4o".into(),
            ..AiConfig::default()
        }
        .normalized();
        let messages = vec![
            ChatMessage::system(summary_system_prompt(500)),
            ChatMessage::user("请压缩以下旧对话记录：\n\n[用户] 旧问题"),
        ];
        let body = znotes_core::ai::build_chat_body(&config, &messages, None, false);
        let mut transport = DesktopTransport;
        let mut streamed = String::new();
        let response = transport
            .chat(
                &config,
                &body,
                &mut |delta| streamed.push_str(delta),
                &mut |_| {},
                &|| false,
            )
            .expect("summary over http");
        assert_eq!(response.content.trim(), "早期摘要");
        assert_eq!(response.usage.total_tokens, 16);
        assert!(streamed.contains("早期摘要"));
        let seen = handle.join().expect("stub join");
        let body_json: serde_json::Value =
            serde_json::from_str(seen[0].split("\r\n\r\n").nth(1).unwrap()).unwrap();
        assert!(body_json.get("stream").is_none());
        assert!(body_json.get("tools").is_none());
        assert!(body_json["messages"][0]["content"]
            .as_str()
            .unwrap()
            .contains("500 字"));
        assert!(body_json["messages"][1]["content"]
            .as_str()
            .unwrap()
            .contains("旧问题"));

        // DTO accepts a request without max_chars.
        let request: AiSummarizeRequestDto = serde_json::from_value(serde_json::json!({
            "request_id": "sum-1",
            "text": "旧对话"
        }))
        .unwrap();
        assert_eq!(request.max_chars, None);
        assert_eq!(request.request_id, "sum-1");
    }

    #[test]
    fn http_transport_forwards_multimodal_image_parts_to_provider() {
        let sse = [
            r#"data: {"choices":[{"delta":{"content":"看到了"}}]}"#,
            "",
            r#"data: {"choices":[{"delta":{},"finish_reason":"stop"}]}"#,
            "",
            "data: [DONE]",
            "",
        ]
        .join("\n");
        let (port, handle) = spawn_http_stub(vec![(200, "text/event-stream", sse)]);
        let config = AiConfig {
            provider: "custom".into(),
            base_url: format!("http://127.0.0.1:{port}/v1"),
            api_key: "sk-test".into(),
            model: "gpt-4o".into(),
            supports_images: true,
            ..AiConfig::default()
        }
        .normalized();
        let data_url = "data:image/png;base64,iVBORw0KGgo=";
        let message = ChatMessage::user_with_images("看图", vec![data_url.to_string()]);
        let body = znotes_core::ai::build_chat_body(&config, &[message], None, true);
        let mut transport = DesktopTransport;
        let response = transport
            .chat(&config, &body, &mut |_| {}, &mut |_| {}, &|| false)
            .expect("chat over http");
        assert_eq!(response.content, "看到了");
        let seen = handle.join().expect("stub join");
        assert_eq!(seen.len(), 1);
        let body_json: serde_json::Value =
            serde_json::from_str(seen[0].split("\r\n\r\n").nth(1).unwrap()).unwrap();
        let content = &body_json["messages"][0]["content"];
        assert!(content.is_array(), "{content}");
        assert_eq!(content[0]["type"], "text");
        assert_eq!(content[1]["type"], "image_url");
        assert_eq!(content[1]["image_url"]["url"], data_url);
    }

    #[test]
    fn http_transport_reports_provider_error_messages() {
        let (port, handle) = spawn_http_stub(vec![
            (401, "application/json", r#"{"error":{"message":"Authentication Fails"}}"#.to_string()),
            (400, "application/json", r#"{"error":{"message":"tools are not supported"}}"#.to_string()),
        ]);
        let config = AiConfig {
            provider: "custom".into(),
            base_url: format!("http://127.0.0.1:{port}"),
            api_key: "sk-bad".into(),
            ..AiConfig::default()
        }
        .normalized();
        let mut transport = DesktopTransport;
        let error = transport
            .chat(
                &config,
                &serde_json::json!({}),
                &mut |_| {},
                &mut |_| {},
                &|| false,
            )
            .unwrap_err();
        assert!(matches!(error, AiError::Http { status: 401, message } if message.contains("Authentication Fails")));
        let error = transport.list_models(&config).unwrap_err();
        assert!(matches!(error, AiError::Http { status: 400, message } if message.contains("tools")));
        let _ = handle.join();
    }
}
