//! Server-side AI assistant (Phase 2): browser AI chat proxied through the
//! Z-Notes sync server.
//!
//! The desktop assistant runs the agent loop locally against the vault SQLite
//! database (`znotes_core::ai`). The browser build has no local database, so
//! this module runs the same loop on the server against the account's vault
//! snapshot:
//!
//! * `POST /api/ai/chat` — account bearer auth; the request body matches the
//!   desktop `AiChatRequestDto` (`request_id`, `session_id`, `messages`,
//!   `note_context`). The response is a `text/event-stream` whose `data:`
//!   frames are the same JSON payloads the desktop emits on `ai:event`
//!   (`request_id`, `session_id`, `kind` + fields).
//! * `rpc` commands (via `POST /api/web/rpc/{command}`):
//!   `preferences_get`, `preferences_update`, `ai_config_update`,
//!   `ai_list_models`, `ai_usage_summary`, `ai_cancel`.
//!
//! Provider configuration comes from the account's synced snapshot
//! preferences (`preferences.ai`), so AI settings edited on the browser and
//! the desktop stay shared. The raw API key stays server-side; RPC responses
//! only carry the masked hint. Usage rows are stored per account in the
//! `ai_usage` table (schema migration 9).

pub mod agent;
pub mod config;
pub mod preferences;
pub mod protocol;
pub mod tools;
pub mod transport;
pub mod usage;

use std::collections::HashMap;
use std::convert::Infallible;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};

use axum::body::{Body, Bytes};
use axum::extract::State;
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use serde::Deserialize;
use serde_json::{json, Value};
use tokio::sync::mpsc;

use crate::auth::authenticate;
use crate::history::{actor_for_context, Actor};
use crate::store::{AiUsageRecord, StoreError};
use crate::web::RpcError;
use crate::{ApiError, AppState};

use agent::{
    run_agent_with_runner, AgentEvent, AgentOptions, AiError, ChatTransport as _, NoteContext,
    MAX_AGENT_STEPS,
};
use config::{default_models_for_provider, parse_models_payload, AiConfig, ModelInfo};
use preferences::{
    apply_ai_config_update, apply_models_overrides, preferences_dto, preferences_from_snapshot,
    preferences_to_value, AiConfigUpdate, AiModelsRequest, Preferences, PreferencesUpdate,
};
use protocol::{
    build_chat_body, validate_image_data_url, ChatMessage, MAX_IMAGES_PER_MESSAGE,
    MAX_IMAGES_PER_REQUEST,
};
use tools::ToolContext;
use transport::ServerTransport;

/// Largest accepted chat request body (messages + note context + images).
pub const MAX_CHAT_BODY_BYTES: usize = 36 * 1024 * 1024;
/// Largest accepted conversation history length per turn.
pub const MAX_CHAT_MESSAGES: usize = 200;
/// Largest accepted characters in one chat message.
pub const MAX_CHAT_MESSAGE_CHARS: usize = 200_000;
/// Maximum concurrent chat turns one account may run.
pub const MAX_ACTIVE_TURNS_PER_USER: usize = 4;
/// Maximum length of a request / session identifier.
pub const MAX_ID_CHARS: usize = 128;

/* -------------------------------------------------------------------------- */
/* Cancel registry                                                            */
/* -------------------------------------------------------------------------- */

type TurnKey = (String, String);

fn cancels() -> &'static Mutex<HashMap<TurnKey, Arc<AtomicBool>>> {
    static CANCELS: OnceLock<Mutex<HashMap<TurnKey, Arc<AtomicBool>>>> = OnceLock::new();
    CANCELS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn lock_cancels() -> std::sync::MutexGuard<'static, HashMap<TurnKey, Arc<AtomicBool>>> {
    cancels().lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// Register a chat turn and return its cancellation flag. `None` means the
/// account already has [`MAX_ACTIVE_TURNS_PER_USER`] turns running.
fn register_turn(user_id: &str, request_id: &str) -> Option<Arc<AtomicBool>> {
    let mut map = lock_cancels();
    let key = (user_id.to_string(), request_id.to_string());
    if let Some(previous) = map.get(&key) {
        previous.store(true, Ordering::Relaxed);
    } else {
        let active = map.keys().filter(|(owner, _)| owner == user_id).count();
        if active >= MAX_ACTIVE_TURNS_PER_USER {
            return None;
        }
    }
    let flag = Arc::new(AtomicBool::new(false));
    map.insert(key, Arc::clone(&flag));
    Some(flag)
}

fn finish_turn(user_id: &str, request_id: &str, flag: &Arc<AtomicBool>) {
    let mut map = lock_cancels();
    let key = (user_id.to_string(), request_id.to_string());
    if map
        .get(&key)
        .is_some_and(|current| Arc::ptr_eq(current, flag))
    {
        map.remove(&key);
    }
}

/// Cancel a running turn of `user_id`. Returns whether it was still running.
pub fn cancel_turn(user_id: &str, request_id: &str) -> bool {
    let map = lock_cancels();
    match map.get(&(user_id.to_string(), request_id.to_string())) {
        Some(flag) => {
            flag.store(true, Ordering::Relaxed);
            true
        }
        None => false,
    }
}

/* -------------------------------------------------------------------------- */
/* Chat endpoint: POST /api/ai/chat (SSE)                                     */
/* -------------------------------------------------------------------------- */

#[derive(Debug, Default, Deserialize)]
struct ChatImageDto {
    #[serde(default)]
    data_url: String,
}

#[derive(Debug, Default, Deserialize)]
struct ChatMessageDto {
    #[serde(default)]
    role: String,
    #[serde(default)]
    content: String,
    #[serde(default)]
    images: Vec<ChatImageDto>,
}

/// Validate every image attached to the request; returns a friendly error
/// with the HTTP status to use.
fn validate_chat_images(messages: &[ChatMessageDto]) -> Result<(), (StatusCode, &'static str, String)> {
    let mut total = 0usize;
    for message in messages {
        if message.images.len() > MAX_IMAGES_PER_MESSAGE {
            return Err((
                StatusCode::BAD_REQUEST,
                "invalid_args",
                format!("单条消息最多只能包含 {MAX_IMAGES_PER_MESSAGE} 张图片"),
            ));
        }
        total += message.images.len();
        if total > MAX_IMAGES_PER_REQUEST {
            return Err((
                StatusCode::BAD_REQUEST,
                "invalid_args",
                format!("一次对话最多只能包含 {MAX_IMAGES_PER_REQUEST} 张图片，请新开对话后重试"),
            ));
        }
        for image in &message.images {
            if let Err(error) = validate_image_data_url(&image.data_url) {
                let status = if error.contains("过大") {
                    StatusCode::PAYLOAD_TOO_LARGE
                } else {
                    StatusCode::BAD_REQUEST
                };
                let code = if status == StatusCode::PAYLOAD_TOO_LARGE {
                    "too_large"
                } else {
                    "invalid_args"
                };
                return Err((status, code, error));
            }
        }
    }
    Ok(())
}

#[derive(Debug, Default, Deserialize)]
struct NoteContextDto {
    #[serde(default)]
    note_id: Option<i64>,
    #[serde(default)]
    title: String,
    #[serde(default)]
    markdown: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
struct ChatRequestDto {
    #[serde(default)]
    request_id: String,
    #[serde(default)]
    session_id: String,
    #[serde(default)]
    messages: Vec<ChatMessageDto>,
    #[serde(default)]
    note_context: Option<NoteContextDto>,
}

/// Serialise one agent event into the desktop-compatible `ai:event` payload
/// (adds `request_id` / `session_id` beside `kind` and its fields).
pub fn event_payload(request_id: &str, session_id: &str, event: &AgentEvent) -> Value {
    let mut value = serde_json::to_value(event).unwrap_or_else(|_| json!({}));
    if let Value::Object(map) = &mut value {
        map.insert("request_id".to_string(), json!(request_id));
        map.insert("session_id".to_string(), json!(session_id));
    }
    value
}

/// Load the account's AI provider config from the synced snapshot preferences
/// (defaults when the snapshot or preferences are absent).
fn load_ai_config(state: &AppState, user_id: &str) -> AiConfig {
    let preferences = {
        let _guard = crate::vault::lock();
        match crate::vault::load_locked(state, user_id) {
            Ok((snapshot, _exists)) => preferences_from_snapshot(&snapshot),
            Err(_) => Preferences::default(),
        }
    };
    preferences.ai.normalized()
}

/// `POST /api/ai/chat` — account bearer token; streams `ai:event` payloads as
/// Server-Sent Events (`data: {json}\n\n`).
pub async fn chat_handler(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let context = match authenticate(&state, &headers) {
        Ok(context) => context,
        Err(error) => return error.into_response(),
    };
    if body.len() > MAX_CHAT_BODY_BYTES {
        return ApiError::new(
            StatusCode::PAYLOAD_TOO_LARGE,
            "too_large",
            "对话请求内容过大",
        )
        .into_response();
    }
    let request: ChatRequestDto = match serde_json::from_slice(&body) {
        Ok(request) => request,
        Err(error) => {
            return ApiError::bad_request("invalid_args", format!("无效的对话请求：{error}"))
                .into_response()
        }
    };
    let request_id = request.request_id.trim().to_string();
    if request_id.is_empty() {
        return ApiError::bad_request("invalid_args", "缺少请求标识").into_response();
    }
    if request_id.chars().count() > MAX_ID_CHARS
        || request.session_id.chars().count() > MAX_ID_CHARS
    {
        return ApiError::bad_request("invalid_args", "请求标识过长").into_response();
    }
    if request.messages.len() > MAX_CHAT_MESSAGES {
        return ApiError::bad_request("too_many_messages", "对话消息过多").into_response();
    }
    let total_chars: usize = request.messages.iter().map(|m| m.content.chars().count()).sum();
    if total_chars > MAX_CHAT_MESSAGE_CHARS.saturating_mul(4)
        || request
            .messages
            .iter()
            .any(|m| m.content.chars().count() > MAX_CHAT_MESSAGE_CHARS)
    {
        return ApiError::new(StatusCode::PAYLOAD_TOO_LARGE, "too_large", "对话消息过长")
            .into_response();
    }
    if let Err((status, code, message)) = validate_chat_images(&request.messages) {
        return ApiError::new(status, code, message).into_response();
    }

    let user_id = context.user_id.clone();
    let actor = actor_for_context(&state, &context);
    let cancel_flag = match register_turn(&user_id, &request_id) {
        Some(flag) => flag,
        None => {
            return ApiError::new(
                StatusCode::TOO_MANY_REQUESTS,
                "too_many_requests",
                "同时进行的 AI 请求过多，请等待当前回复完成",
            )
            .into_response()
        }
    };

    let (tx, rx) = mpsc::unbounded_channel::<Option<String>>();
    let session_id = request.session_id.clone();
    let messages: Vec<ChatMessage> = request
        .messages
        .iter()
        .map(|message| ChatMessage {
            role: message.role.clone(),
            content: Some(message.content.clone()),
            images: message
                .images
                .iter()
                .map(|image| image.data_url.trim().to_string())
                .collect(),
            ..ChatMessage::default()
        })
        .collect();
    let note_context = request.note_context.map(|context| NoteContext {
        note_id: context.note_id,
        title: context.title,
        markdown: context.markdown,
    });

    let thread_state = Arc::clone(&state);
    let thread_user_id = user_id.clone();
    let thread_request_id = request_id.clone();
    let thread_session_id = session_id.clone();
    let thread_flag = Arc::clone(&cancel_flag);
    let spawn = std::thread::Builder::new()
        .name("znotes-ai-chat".to_string())
        .spawn(move || {
            run_turn_thread(
                thread_state,
                thread_user_id,
                thread_request_id,
                thread_session_id,
                actor,
                messages,
                note_context,
                tx,
                thread_flag,
            );
        });
    if let Err(error) = spawn {
        finish_turn(&user_id, &request_id, &cancel_flag);
        return ApiError::internal(format!("无法启动 AI 任务：{error}")).into_response();
    }

    let stream = futures_util::stream::unfold(rx, |mut rx| async move {
        match rx.recv().await {
            Some(Some(frame)) => Some((Ok::<_, Infallible>(Bytes::from(frame)), rx)),
            _ => None,
        }
    });
    match Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, "text/event-stream; charset=utf-8")
        .header(header::CACHE_CONTROL, "no-cache")
        .header("x-accel-buffering", "no")
        .body(Body::from_stream(stream))
    {
        Ok(response) => response,
        Err(error) => ApiError::internal(format!("无法构建流式响应：{error}")).into_response(),
    }
}

#[allow(clippy::too_many_arguments)]
fn run_turn_thread(
    state: Arc<AppState>,
    user_id: String,
    request_id: String,
    session_id: String,
    actor: Actor,
    history: Vec<ChatMessage>,
    note_context: Option<NoteContext>,
    tx: mpsc::UnboundedSender<Option<String>>,
    cancel_flag: Arc<AtomicBool>,
) {
    let config = load_ai_config(state.as_ref(), &user_id);
    let provider = config.provider.clone();
    let mut transport = ServerTransport;
    let ctx = ToolContext {
        state: Arc::clone(&state),
        user_id: user_id.clone(),
        actor,
    };
    let allow_images = config.supports_images;
    let mut runner = |name: &str, arguments: &str| {
        tools::execute_tool_with_options(&ctx, name, arguments, allow_images)
    };
    let emit_state = Arc::clone(&state);
    let emit_user_id = user_id.clone();
    let emit_request_id = request_id.clone();
    let emit_session_id = session_id.clone();
    let emit_provider = provider.clone();
    let emit_tx = tx.clone();
    let emit_flag = Arc::clone(&cancel_flag);
    let mut emit = |event: AgentEvent| {
        if let AgentEvent::Usage {
            model,
            prompt_tokens,
            completion_tokens,
            total_tokens,
            ..
        } = &event
        {
            let _ = emit_state.store.record_ai_usage(
                &emit_user_id,
                &AiUsageRecord {
                    created_at_ms: usage::now_ms(),
                    provider: emit_provider.clone(),
                    model: model.clone(),
                    request_kind: "chat".to_string(),
                    session_id: Some(emit_session_id.clone()),
                    prompt_tokens: *prompt_tokens,
                    completion_tokens: *completion_tokens,
                    total_tokens: *total_tokens,
                },
            );
        }
        let payload = event_payload(&emit_request_id, &emit_session_id, &event);
        let frame = format!("data: {}\n\n", payload);
        if emit_tx.send(Some(frame)).is_err() {
            // The browser disconnected: stop reading from the provider.
            emit_flag.store(true, Ordering::Relaxed);
        }
    };
    let options = AgentOptions {
        max_steps: MAX_AGENT_STEPS,
        current_note: note_context,
        ..AgentOptions::default()
    };
    let outcome = run_agent_with_runner(
        &mut transport,
        &config,
        &history,
        &options,
        &mut emit,
        &|| cancel_flag.load(Ordering::Relaxed),
        &mut runner,
    );
    match outcome {
        Ok(_) => {}
        Err(AiError::Cancelled) => emit(AgentEvent::Cancelled),
        Err(error) => emit(AgentEvent::Error {
            message: error.to_string(),
        }),
    }
    finish_turn(&user_id, &request_id, &cancel_flag);
    drop(tx);
}

/* -------------------------------------------------------------------------- */
/* RPC commands (POST /api/web/rpc/{command})                                 */
/* -------------------------------------------------------------------------- */

/// `preferences_get` — synced preferences with the AI key masked.
pub(crate) fn rpc_preferences_get(state: &Arc<AppState>, user_id: &str) -> Result<Value, RpcError> {
    let (snapshot, _exists) =
        crate::vault::read_snapshot(state, user_id).map_err(RpcError::internal)?;
    let preferences = preferences_from_snapshot(&snapshot);
    Ok(preferences_dto(&preferences))
}

fn input_value(args: &Value) -> Value {
    args.get("input").cloned().unwrap_or_else(|| args.clone())
}

/// `preferences_update` — update theme / editor timings inside the account
/// snapshot (preserves the AI config) and bump `updated_at`.
pub(crate) fn rpc_preferences_update(
    state: &Arc<AppState>,
    actor: &Actor,
    user_id: &str,
    args: &Value,
) -> Result<Value, RpcError> {
    let input: PreferencesUpdate = serde_json::from_value(input_value(args))
        .map_err(|error| RpcError::invalid(format!("无效的偏好设置：{error}")))?;
    let _guard = crate::vault::lock();
    let (mut snapshot, _exists) =
        crate::vault::load_locked(state.as_ref(), user_id).map_err(RpcError::internal)?;
    let mut preferences = preferences_from_snapshot(&snapshot);
    let now = preferences::now_iso_utc();
    preferences::apply_preferences_update(&mut preferences, &input, &now);
    snapshot.preferences = Some(preferences_to_value(&preferences));
    crate::vault::save_locked_by(
        state.as_ref(),
        user_id,
        &mut snapshot,
        Some(&actor.author),
        Some(&actor.device),
    )
    .map_err(RpcError::internal)?;
    Ok(preferences_dto(&preferences))
}

/// `ai_config_update` — update the AI provider config inside the account
/// snapshot (keeps the stored key when `api_key` is absent; clears it when
/// `Some("")`).
pub(crate) fn rpc_ai_config_update(
    state: &Arc<AppState>,
    actor: &Actor,
    user_id: &str,
    args: &Value,
) -> Result<Value, RpcError> {
    let input: AiConfigUpdate = serde_json::from_value(input_value(args))
        .map_err(|error| RpcError::invalid(format!("无效的 AI 配置：{error}")))?;
    let _guard = crate::vault::lock();
    let (mut snapshot, _exists) =
        crate::vault::load_locked(state.as_ref(), user_id).map_err(RpcError::internal)?;
    let mut preferences = preferences_from_snapshot(&snapshot);
    let now = preferences::now_iso_utc();
    apply_ai_config_update(&mut preferences, &input, &now);
    snapshot.preferences = Some(preferences_to_value(&preferences));
    crate::vault::save_locked_by(
        state.as_ref(),
        user_id,
        &mut snapshot,
        Some(&actor.author),
        Some(&actor.device),
    )
    .map_err(RpcError::internal)?;
    Ok(preferences_dto(&preferences))
}

fn model_dto(model: ModelInfo) -> Value {
    json!({
        "id": model.id,
        "owned_by": model.owned_by,
        "context_length": model.context_length,
        "supports_images": model.supports_images,
        "capability_source": model.capability_source,
    })
}

fn fallback_models_dto(provider: &str, notice: String) -> Value {
    let models: Vec<Value> = default_models_for_provider(provider)
        .into_iter()
        .map(model_dto)
        .collect();
    json!({ "models": models, "fetched": false, "notice": notice })
}

/// `ai_list_models` — fetch the provider's `/models` list using the account's
/// stored config (plus optional unsaved overrides from the settings form).
/// Never fails for a provider HTTP/network problem: returns built-in fallback
/// models plus a friendly notice instead.
pub(crate) async fn rpc_ai_list_models(
    state: &Arc<AppState>,
    user_id: &str,
    args: &Value,
) -> Result<Value, RpcError> {
    let input: AiModelsRequest = serde_json::from_value(input_value(args)).unwrap_or_default();
    let stored = {
        let (snapshot, _exists) =
            crate::vault::read_snapshot(state, user_id).map_err(RpcError::internal)?;
        preferences_from_snapshot(&snapshot).ai
    };
    let config = apply_models_overrides(&stored, &input);
    let provider = config.provider.clone();
    if config.base_url.trim().is_empty() {
        return Ok(fallback_models_dto(
            &provider,
            "请先填写服务地址（Base URL），再获取模型列表。".to_string(),
        ));
    }
    let result = tokio::task::spawn_blocking(move || {
        let mut transport = ServerTransport;
        transport.list_models(&config)
    })
    .await
    .unwrap_or_else(|error| Err(AiError::Transport(error.to_string())));
    match result {
        Ok(payload) => {
            let models: Vec<Value> = parse_models_payload(&payload)
                .into_iter()
                .map(model_dto)
                .collect();
            if models.is_empty() {
                Ok(fallback_models_dto(
                    &provider,
                    "该服务没有返回模型列表，可手动填写模型名称。".to_string(),
                ))
            } else {
                Ok(json!({ "models": models, "fetched": true, "notice": Value::Null }))
            }
        }
        Err(error) => {
            let has_fallback = !default_models_for_provider(&provider).is_empty();
            let notice = if has_fallback {
                format!("无法获取模型列表（{error}），已显示内置推荐模型，可手动填写模型名。")
            } else {
                format!("无法获取模型列表：{error}。可手动填写模型名称与上下文长度。")
            };
            Ok(fallback_models_dto(&provider, notice))
        }
    }
}

/// `ai_usage_summary` — aggregated usage of the calling account for the last
/// `days` UTC calendar days.
pub(crate) fn rpc_ai_usage_summary(
    state: &Arc<AppState>,
    user_id: &str,
    args: &Value,
) -> Result<Value, RpcError> {
    let days = args
        .get("days")
        .and_then(|value| {
            value
                .as_u64()
                .or_else(|| value.as_i64().map(|n| n.max(0) as u64))
                .or_else(|| value.as_str().and_then(|text| text.trim().parse().ok()))
        })
        .unwrap_or(7)
        .clamp(1, 365) as u32;
    let now = usage::now_ms();
    let today = now.div_euclid(86_400_000);
    let start_day = today - i64::from(days) + 1;
    let since_ms = start_day.saturating_mul(86_400_000);
    let records = state
        .store
        .ai_usage_since(user_id, since_ms)
        .map_err(|error: StoreError| RpcError::internal(error.to_string()))?;
    let summary = usage::summarize_usage(&records, days, now);
    serde_json::to_value(&summary).map_err(|error| RpcError::internal(error.to_string()))
}

/// Limits for the one-shot conversation summary used by auto-compaction.
pub const MAX_SUMMARY_INPUT_CHARS: usize = 120_000;
pub const DEFAULT_SUMMARY_MAX_CHARS: u32 = 1200;
pub const MIN_SUMMARY_MAX_CHARS: u32 = 200;
pub const MAX_SUMMARY_MAX_CHARS: u32 = 4000;

fn summary_system_prompt(max_chars: u32) -> String {
    format!(
        "你是一个对话压缩助手。请把用户提供的旧对话记录压缩成一段简洁、信息完整的摘要，用于替代原对话继续后续交流。\n\
要求：\n\
1. 保留用户的目标、关键事实、已确认的结论与决定、未完成事项与待办、重要的笔记标题与 id、文件路径、数值、代码要点和工具调用结果。\n\
2. 忽略寒暄与重复内容，不要编造原文没有的信息。\n\
3. 按主题或时间顺序分点组织，尽量控制在 {max_chars} 字以内。\n\
4. 只输出摘要正文，不要添加多余说明或 Markdown 代码围栏。"
    )
}

#[derive(Debug, Default, Deserialize)]
struct SummarizeRequestDto {
    #[serde(default)]
    request_id: String,
    #[serde(default)]
    text: String,
    #[serde(default)]
    max_chars: Option<u32>,
}

/// `ai_summarize` — one-shot non-tool summary of an old conversation slice
/// (used by the browser AI panel's automatic context compaction).
pub(crate) async fn rpc_ai_summarize(
    state: &Arc<AppState>,
    user_id: &str,
    args: &Value,
) -> Result<Value, RpcError> {
    let raw = args
        .get("request")
        .cloned()
        .unwrap_or_else(|| input_value(args));
    let input: SummarizeRequestDto = serde_json::from_value(raw)
        .map_err(|error| RpcError::invalid(format!("无效的摘要请求：{error}")))?;
    let request_id = input.request_id.trim().to_string();
    if request_id.is_empty() || request_id.chars().count() > MAX_ID_CHARS {
        return Err(RpcError::invalid("缺少或无效的请求标识"));
    }
    let text = input.text.trim().to_string();
    if text.is_empty() {
        return Err(RpcError::invalid("要压缩的对话内容为空"));
    }
    if text.chars().count() > MAX_SUMMARY_INPUT_CHARS {
        return Err(RpcError::invalid("要压缩的对话内容过长"));
    }
    let max_chars = input
        .max_chars
        .unwrap_or(DEFAULT_SUMMARY_MAX_CHARS)
        .clamp(MIN_SUMMARY_MAX_CHARS, MAX_SUMMARY_MAX_CHARS);
    let cancel_flag = match register_turn(user_id, &request_id) {
        Some(flag) => flag,
        None => {
            return Err(RpcError::invalid(
                "同时进行的 AI 请求过多，请等待当前回复完成",
            ))
        }
    };
    let finish_flag = Arc::clone(&cancel_flag);
    let config = load_ai_config(state.as_ref(), user_id);
    let provider = config.provider.clone();
    let usage_user = user_id.to_string();
    let usage_session = request_id.clone();
    let result = tokio::task::spawn_blocking(move || -> Result<(String, protocol::Usage, String), AiError> {
        let mut transport = ServerTransport;
        let messages = vec![
            ChatMessage::system(summary_system_prompt(max_chars)),
            ChatMessage::user(format!("请压缩以下旧对话记录：\n\n{text}")),
        ];
        let body = build_chat_body(&config, &messages, None, false);
        let response = transport.chat(
            &config,
            &body,
            &mut |_| {},
            &mut |_| {},
            &|| cancel_flag.load(Ordering::Relaxed),
        )?;
        let summary = response.content.trim().to_string();
        if summary.is_empty() {
            return Err(AiError::Protocol("摘要服务返回了空内容".to_string()));
        }
        let model = response
            .model
            .clone()
            .filter(|name| !name.trim().is_empty())
            .unwrap_or_else(|| config.model.clone());
        Ok((summary, response.usage.normalized(), model))
    })
    .await
    .unwrap_or_else(|error| Err(AiError::Transport(error.to_string())));
    finish_turn(user_id, &request_id, &finish_flag);
    match result {
        Ok((summary, usage, model)) => {
            if usage.total_tokens > 0 {
                let _ = state.store.record_ai_usage(
                    &usage_user,
                    &AiUsageRecord {
                        created_at_ms: usage::now_ms(),
                        provider,
                        model,
                        request_kind: "summary".to_string(),
                        session_id: Some(usage_session),
                        prompt_tokens: usage.prompt_tokens,
                        completion_tokens: usage.completion_tokens,
                        total_tokens: usage.total_tokens,
                    },
                );
            }
            Ok(json!({ "summary": summary }))
        }
        Err(AiError::Cancelled) => Err(RpcError::invalid("已取消压缩")),
        Err(error) => Err(RpcError::invalid(error.to_string())),
    }
}

/// `ai_cancel` — ask a running turn of the calling account to stop.
pub(crate) fn rpc_ai_cancel(user_id: &str, args: &Value) -> Result<Value, RpcError> {
    let request_id = args
        .get("request_id")
        .or_else(|| args.get("requestId"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty());
    let cancelled = request_id
        .map(|request_id| cancel_turn(user_id, request_id))
        .unwrap_or(false);
    Ok(Value::Bool(cancelled))
}
