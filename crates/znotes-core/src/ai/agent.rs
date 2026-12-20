//! The tool-calling agent loop.
//!
//! `run_agent` drives one assistant turn: it sends the conversation and tool
//! definitions to the model, streams text deltas back through `emit`, executes
//! any requested tools against the vault database (in Rust), feeds the tool
//! results back to the model and repeats until the model answers without a
//! tool call (or the step limit is reached).
//!
//! The HTTP transport is abstracted behind [`ChatTransport`] so the loop is
//! tested with a scripted mock; the desktop crate supplies the real
//! HTTPS/SSE implementation.

use std::time::{SystemTime, UNIX_EPOCH};

use rusqlite::Connection;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::config::{AiConfig, DEFAULT_CONTEXT_LENGTH};
use super::protocol::{build_chat_body, ChatMessage, ChatResponse, Usage};
use super::tools::{execute_tool, tool_definitions, tool_display_name, ToolExecution};

/// Default maximum number of model round-trips per user message.
pub const MAX_AGENT_STEPS: usize = 8;
/// Maximum characters of the open note included in the system prompt.
pub const NOTE_CONTEXT_CHAR_LIMIT: usize = 12_000;

/// Errors surfaced by the agent loop.
#[derive(Debug, Clone, PartialEq)]
pub enum AiError {
    /// The user cancelled the request.
    Cancelled,
    /// Configuration is incomplete (missing API key / model / base URL).
    Config(String),
    /// The HTTP request failed (status + provider message).
    Http { status: u16, message: String },
    /// The response could not be parsed.
    Protocol(String),
    /// Network / transport failure without an HTTP status.
    Transport(String),
}

impl std::fmt::Display for AiError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            AiError::Cancelled => write!(f, "已取消"),
            AiError::Config(message) => write!(f, "{message}"),
            AiError::Http { status, message } => {
                if message.is_empty() {
                    write!(f, "AI 服务返回错误（HTTP {status}）")
                } else {
                    write!(f, "AI 服务返回错误（HTTP {status}）：{message}")
                }
            }
            AiError::Protocol(message) => write!(f, "AI 响应格式异常：{message}"),
            AiError::Transport(message) => write!(f, "无法连接 AI 服务：{message}"),
        }
    }
}

impl std::error::Error for AiError {}

/// Streaming / lifecycle event emitted to the UI.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum AgentEvent {
    /// Incremental answer text.
    TextDelta { text: String },
    /// Incremental reasoning text (reasoning models only).
    ReasoningDelta { text: String },
    /// A tool call started.
    ToolStarted {
        call_id: String,
        name: String,
        label: String,
        arguments: Value,
    },
    /// A tool call finished (success or failure).
    ToolFinished {
        call_id: String,
        name: String,
        label: String,
        ok: bool,
        summary: String,
        mutated: bool,
        note_id: Option<i64>,
        created_note_id: Option<i64>,
        /// Every note id touched by the call (JS batches can touch several).
        #[serde(default)]
        note_ids: Vec<i64>,
    },
    /// Token usage for one model request.
    Usage {
        step: u32,
        model: String,
        prompt_tokens: u64,
        completion_tokens: u64,
        total_tokens: u64,
    },
    /// The final answer completed.
    Done { content: String },
    /// The user stopped the turn.
    Cancelled,
    /// The turn failed.
    Error { message: String },
}

/// Context about the note currently open in the editor.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
pub struct NoteContext {
    #[serde(default)]
    pub note_id: Option<i64>,
    #[serde(default)]
    pub title: String,
    /// Current editor Markdown (may be unsaved); truncated for the prompt.
    #[serde(default)]
    pub markdown: Option<String>,
}

/// Per-turn options.
#[derive(Debug, Clone, Default)]
pub struct AgentOptions {
    pub max_steps: usize,
    pub current_note: Option<NoteContext>,
}

/// One model request's usage (returned for recording).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct RequestUsage {
    pub step: u32,
    pub model: String,
    pub usage: Usage,
}

/// Result of a completed agent turn.
#[derive(Debug, Clone, PartialEq, Default)]
pub struct AgentOutcome {
    pub content: String,
    pub usages: Vec<RequestUsage>,
    pub mutated: bool,
    pub steps: usize,
}

/// Transport used by the agent loop (the desktop crate implements it over
/// HTTPS; tests supply a scripted mock).
pub trait ChatTransport {
    /// Send one chat-completions request and return the assembled response.
    /// Streaming text/reasoning deltas may be forwarded through the callbacks
    /// as they arrive; the returned response must carry the full content,
    /// tool calls and usage.
    fn chat(
        &mut self,
        config: &AiConfig,
        body: &Value,
        on_text: &mut dyn FnMut(&str),
        on_reasoning: &mut dyn FnMut(&str),
        is_cancelled: &dyn Fn() -> bool,
    ) -> Result<ChatResponse, AiError>;

    /// Fetch the provider's model list (`GET /models`). The raw JSON payload is
    /// returned so the caller can parse capabilities.
    fn list_models(&mut self, config: &AiConfig) -> Result<Value, AiError>;
}

/// Current UTC date as `YYYY-MM-DD`.
pub fn today_utc() -> String {
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_secs() as i64)
        .unwrap_or(0);
    let days = secs.div_euclid(86_400);
    let (year, month, day) = civil_from_days(days);
    format!("{year:04}-{month:02}-{day:02}")
}

/// Howard Hinnant's `civil_from_days`.
pub fn civil_from_days(days: i64) -> (i64, i64, i64) {
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    (if m <= 2 { y + 1 } else { y }, m, d)
}

/// Build the system prompt sent ahead of the conversation.
pub fn build_system_prompt(options: &AgentOptions) -> String {
    let mut prompt = String::new();
    prompt.push_str(
        "你是 Z-Notes 笔记库中的 AI 助手。你可以调用工具查看、检索、创建和修改用户的笔记。\n\
规则：\n\
1. 使用与用户相同的语言回答（默认中文），简洁、准确。\n\
2. 涉及笔记内容时必须先调用工具读取或检索，不要编造不存在的笔记或正文。\n\
3. 需要定位笔记时先使用 list_folders / list_notes / search_notes，再按需 read_note。\n\
4. 修改长笔记的局部内容时优先使用 replace_in_note（按 old_text 精确替换，可指定 occurrence/all/heading/paragraph），不需要先读完整篇；read_note 返回 truncated=true 时不要用 update_note 的 replace 整篇覆盖，以免丢失未读内容。update_note 仅用于确知完整正文时。\n\
5. 用户明确要求修改或创建笔记时，直接调用 replace_in_note / update_note / create_note；若指令含糊，先确认再改。\n\
6. 修改笔记后简要说明改了哪篇笔记（标题与 id）以及改了什么。\n\
7. 工具返回的 JSON 是真实数据；失败时根据错误信息调整参数或向用户说明。\n\
8. 需要批量处理、解析网页/接口数据或一次完成多步搜索与替换时，可使用 run_javascript 在隔离沙箱中执行 JavaScript（支持 fetch 与 notes.*，超时 10 秒）；沙箱里的笔记修改会真实保存并进入历史，执行前确认符合用户意图，不要执行破坏性、删除性或泄露隐私的代码。\n",
    );
    prompt.push_str(&format!("当前日期：{}。\n", today_utc()));
    if let Some(note) = &options.current_note {
        let title = if note.title.trim().is_empty() {
            "未命名"
        } else {
            note.title.trim()
        };
        match note.note_id {
            Some(id) => prompt.push_str(&format!("当前打开的笔记：《{title}》（id: {id}）。\n")),
            None => prompt.push_str(&format!("当前打开的笔记：《{title}》。\n")),
        }
        if let Some(markdown) = note.markdown.as_ref().filter(|text| !text.trim().is_empty()) {
            let chars: Vec<char> = markdown.chars().collect();
            let body: String = if chars.len() > NOTE_CONTEXT_CHAR_LIMIT {
                let mut cut: String = chars.into_iter().take(NOTE_CONTEXT_CHAR_LIMIT).collect();
                cut.push_str("\n…（已截断）");
                cut
            } else {
                markdown.clone()
            };
            prompt.push_str("当前笔记正文（编辑器中可见内容，供参考；需要最新内容可调用 read_note）：\n<<<\n");
            prompt.push_str(&body);
            prompt.push_str("\n>>>\n");
        }
    }
    prompt
}

/// Keep only user/assistant turns with text from the frontend history.
pub fn history_messages(history: &[ChatMessage]) -> Vec<ChatMessage> {
    history
        .iter()
        .filter(|message| matches!(message.role.as_str(), "user" | "assistant"))
        .filter_map(|message| {
            let content = message.content.clone().unwrap_or_default();
            if content.trim().is_empty() && message.tool_calls.is_empty() {
                return None;
            }
            Some(ChatMessage {
                role: message.role.clone(),
                content: Some(content),
                tool_calls: Vec::new(),
                tool_call_id: None,
                name: None,
            })
        })
        .collect()
}

fn looks_like_tool_unsupported(error: &AiError) -> bool {
    match error {
        AiError::Http { status, message } => {
            if !(400..500).contains(status) {
                return false;
            }
            let lower = message.to_ascii_lowercase();
            let mentions_tool = lower.contains("tool") || lower.contains("function");
            let unsupported = lower.contains("not support")
                || lower.contains("unsupported")
                || lower.contains("not allowed")
                || lower.contains("does not support")
                || lower.contains("unknown")
                || lower.contains("invalid")
                || lower.contains("cannot");
            mentions_tool && unsupported
        }
        _ => false,
    }
}

/// Run one assistant turn until the model produces a final answer.
///
/// `emit` receives streaming text, tool lifecycle and usage events; `cancel`
/// is polled between steps and before each tool so a user "stop" takes effect
/// promptly.
pub fn run_agent(
    conn: &Connection,
    transport: &mut dyn ChatTransport,
    config: &AiConfig,
    history: &[ChatMessage],
    options: &AgentOptions,
    emit: &mut dyn FnMut(AgentEvent),
    cancel: &dyn Fn() -> bool,
) -> Result<AgentOutcome, AiError> {
    let mut runner = |name: &str, arguments: &str| execute_tool(conn, name, arguments);
    run_agent_with_runner(
        conn,
        transport,
        config,
        history,
        options,
        emit,
        cancel,
        &mut runner,
    )
}

/// Like [`run_agent`], but tool execution is delegated to `runner` so the
/// host can execute frontend-only tools (e.g. the JavaScript sandbox) while
/// keeping the Rust note tools as the default.
#[allow(clippy::too_many_arguments)]
pub fn run_agent_with_runner(
    _conn: &Connection,
    transport: &mut dyn ChatTransport,
    config: &AiConfig,
    history: &[ChatMessage],
    options: &AgentOptions,
    emit: &mut dyn FnMut(AgentEvent),
    cancel: &dyn Fn() -> bool,
    runner: &mut dyn FnMut(&str, &str) -> ToolExecution,
) -> Result<AgentOutcome, AiError> {
    let config = config.clone().normalized();
    if config.api_key.trim().is_empty() && config.provider == super::config::PROVIDER_DEEPSEEK {
        return Err(AiError::Config(
            "请先在「设置 → AI」中填写 DeepSeek 的 API Key（自定义 API 允许留空）。".to_string(),
        ));
    }
    if config.model.trim().is_empty() {
        return Err(AiError::Config("请先在「设置 → AI 与用量」中选择模型。".to_string()));
    }
    if config.base_url.trim().is_empty() {
        return Err(AiError::Config("请先在「设置 → AI 与用量」中填写服务地址。".to_string()));
    }
    let max_steps = if options.max_steps == 0 {
        MAX_AGENT_STEPS
    } else {
        options.max_steps
    };
    let tools = tool_definitions();
    let mut messages = vec![ChatMessage::system(build_system_prompt(options))];
    messages.extend(history_messages(history));

    let mut outcome = AgentOutcome::default();
    let mut tools_enabled = true;
    let mut tool_fallback_used = false;
    let mut step: u32 = 0;
    let mut model = config.model.clone();

    while (step as usize) < max_steps {
        if cancel() {
            return Err(AiError::Cancelled);
        }
        let request_body = build_chat_body(
            &config,
            &messages,
            tools_enabled.then_some(tools.as_slice()),
            true,
        );
        let emit_cell = std::cell::RefCell::new(&mut *emit);
        let response = match transport.chat(
            &config,
            &request_body,
            &mut |text| {
                (emit_cell.borrow_mut())(AgentEvent::TextDelta { text: text.to_string() })
            },
            &mut |text| {
                (emit_cell.borrow_mut())(AgentEvent::ReasoningDelta { text: text.to_string() })
            },
            cancel,
        ) {
            Ok(response) => response,
            Err(error) if tools_enabled && !tool_fallback_used && looks_like_tool_unsupported(&error) => {
                // Model does not support function calling: retry the same
                // conversation without tools and tell the model to answer
                // directly from context.
                tools_enabled = false;
                tool_fallback_used = true;
                if let Some(system) = messages.first_mut() {
                    if let Some(content) = system.content.as_mut() {
                        content.push_str(
                            "\n注意：当前模型不支持工具调用，请直接根据对话与已有上下文回答；需要访问笔记时说明无法读取。\n",
                        );
                    }
                }
                continue;
            }
            Err(error) => return Err(error),
        };
        if cancel() {
            return Err(AiError::Cancelled);
        }
        if cancel() {
            return Err(AiError::Cancelled);
        }
        if let Some(reported) = response.model.as_ref().filter(|name| !name.trim().is_empty()) {
            model = reported.clone();
        }
        let usage = response.usage.normalized();
        emit(AgentEvent::Usage {
            step,
            model: model.clone(),
            prompt_tokens: usage.prompt_tokens,
            completion_tokens: usage.completion_tokens,
            total_tokens: usage.total_tokens,
        });
        outcome.usages.push(RequestUsage {
            step,
            model: model.clone(),
            usage,
        });
        outcome.steps = step as usize + 1;

        if tools_enabled && !response.tool_calls.is_empty() {
            let mut assistant = ChatMessage {
                role: "assistant".to_string(),
                content: if response.content.is_empty() {
                    None
                } else {
                    Some(response.content.clone())
                },
                tool_calls: response.tool_calls.clone(),
                tool_call_id: None,
                name: None,
            };
            if assistant.content.is_none() {
                // OpenAI accepts content: null for assistant tool calls.
                assistant.content = Some(String::new());
            }
            messages.push(assistant);
            for call in &response.tool_calls {
                if cancel() {
                    return Err(AiError::Cancelled);
                }
                let label = tool_display_name(&call.name).to_string();
                let parsed = call.parsed_arguments();
                emit(AgentEvent::ToolStarted {
                    call_id: call.id.clone(),
                    name: call.name.clone(),
                    label: label.clone(),
                    arguments: parsed.clone(),
                });
                let execution: ToolExecution = runner(&call.name, &call.arguments);
                if execution.mutated {
                    outcome.mutated = true;
                }
                emit(AgentEvent::ToolFinished {
                    call_id: call.id.clone(),
                    name: call.name.clone(),
                    label,
                    ok: execution.ok,
                    summary: execution.summary.clone(),
                    mutated: execution.mutated,
                    note_id: execution.note_id,
                    created_note_id: execution.created_note_id,
                    note_ids: execution.note_ids.clone(),
                });
                messages.push(ChatMessage::tool(call.id.clone(), call.name.clone(), execution.content));
            }
            step += 1;
            continue;
        }

        let content = if response.content.is_empty() {
            // A reasoning-only response with no answer: surface the reasoning
            // rather than an empty bubble.
            response.reasoning.clone()
        } else {
            response.content.clone()
        };
        outcome.content = content.clone();
        emit(AgentEvent::Done { content });
        return Ok(outcome);
    }

    Err(AiError::Protocol(format!(
        "工具调用超过 {max_steps} 步仍未得到最终回答，已停止"
    )))
}

/// Rough token estimate for a text (used only for tests / diagnostics).
pub fn estimate_tokens(text: &str) -> u64 {
    let chars = text.chars().count() as u64;
    chars.div_ceil(4)
}

/// Effective context length for a config (manual value or default).
pub fn context_length_for(config: &AiConfig) -> u32 {
    config.context_length.unwrap_or(DEFAULT_CONTEXT_LENGTH)
}
