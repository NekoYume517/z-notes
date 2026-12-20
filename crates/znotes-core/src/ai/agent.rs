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

use std::time::{Instant, SystemTime, UNIX_EPOCH};

use rusqlite::Connection;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::config::{AiConfig, DEFAULT_CONTEXT_LENGTH};
use super::protocol::{build_chat_body, ChatMessage, ChatResponse, Usage};
use super::tools::{execute_tool, tool_definitions, tool_display_name, ToolExecution};

/// Default maximum number of model round-trips per user message. Multi-step
/// tool workflows (search -> ranged read -> patch -> verify) can legitimately
/// take more than a handful of rounds, so the default is generous; runaway
/// loops are stopped by the repeat/token/time guards below.
pub const MAX_AGENT_STEPS: usize = 64;
/// Stop when the model repeats the exact same tool call (name + arguments)
/// this many times in a row.
pub const MAX_CONSECUTIVE_IDENTICAL_TOOL_CALLS: usize = 3;
/// Default token budget for one assistant turn (prompt + completion across
/// every model request). `0` in [`AgentOptions`] uses this default.
pub const DEFAULT_AGENT_TOKEN_BUDGET: u64 = 2_000_000;
/// Default wall-clock budget for one assistant turn in milliseconds. `0` in
/// [`AgentOptions`] uses this default.
pub const DEFAULT_AGENT_MAX_DURATION_MS: u64 = 300_000;
/// Maximum characters of the open note included in the system prompt.
pub const NOTE_CONTEXT_CHAR_LIMIT: usize = 12_000;
/// Maximum image parts injected into the conversation from tool results in
/// one model step.
pub const MAX_TOOL_IMAGES_PER_STEP: usize = 6;

/// Errors surfaced by the agent loop.
#[derive(Debug, Clone, PartialEq)]
pub enum AiError {
    /// The user cancelled the request.
    Cancelled,
    /// Configuration is incomplete (missing API key / model / base URL).
    Config(String),
    /// A safety guard stopped the turn (token/time budget or repeated calls).
    Budget(String),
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
            AiError::Budget(message) => write!(f, "{message}"),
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
    /// Maximum model round-trips; `0` uses [`MAX_AGENT_STEPS`].
    pub max_steps: usize,
    pub current_note: Option<NoteContext>,
    /// Token budget for the whole turn; `0` uses [`DEFAULT_AGENT_TOKEN_BUDGET`].
    pub max_total_tokens: u64,
    /// Wall-clock budget for the whole turn; `0` uses [`DEFAULT_AGENT_MAX_DURATION_MS`].
    pub max_duration_ms: u64,
    /// Stop after this many consecutive identical tool calls; `0` uses
    /// [`MAX_CONSECUTIVE_IDENTICAL_TOOL_CALLS`].
    pub max_consecutive_repeats: usize,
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
工作方式（像代码编辑器一样：先定位，小步读取，精确修改，再核对）：\n\
1. 使用与用户相同的语言回答（默认中文），简洁、准确。\n\
2. 涉及笔记内容时必须先调用工具读取或检索，不要编造不存在的笔记或正文。\n\
3. 定位：跨笔记用 list_folders / list_notes / search_notes；在单篇笔记内先用 get_note_outline 查看标题大纲（带行号），或用 search_note 按关键词/正则找匹配行号与上下文。\n\
4. 读取：用 read_note 的 offset（起始行，从 1 开始）与 limit（行数，默认 120，最大 400）分段读取带行号的小范围；返回 total_lines、start_line/end_line 与 truncated。不要一次读取长笔记全文；truncated=true 时用 offset=end_line+1 继续读，只读完成任务需要的部分。\n\
5. 修改：局部修改优先用 edit_note（old_string/new_string，精确匹配原文含空白/换行，默认要求唯一匹配）。找不到或多处匹配时，根据返回的候选行号/上下文补充更多上下文，或用 heading / start_line+end_line 限定范围，或用 replace_all=true。只有确知完整正文时才用 update_note（整篇覆盖/追加），不要用 update_note replace 覆盖未完整读取的长笔记；replace_in_note 为兼容工具。\n\
6. 修改后可以再用 read_note 或 search_note 核对结果；简要说明改了哪篇笔记（标题与 id）以及改了什么。\n\
7. 工具返回的 JSON 是真实数据；失败时根据错误信息（含行号/候选位置）调整参数或向用户说明。\n\
8. 用户明确要求修改或创建笔记时直接执行；若指令含糊，先确认再改。\n\
9. 需要批量处理、解析网页/接口数据或一次完成多步搜索与替换时，可使用 run_javascript 在隔离沙箱中执行 JavaScript（支持 fetch 与 notes.*，超时 10 秒）；notes.read(id, {offset, limit}) 返回带行号的 content。沙箱里的笔记修改会真实保存并进入历史，执行前确认符合用户意图，不要执行破坏性、删除性或泄露隐私的代码。\n\
10. 笔记里的图片在正文中只是 Markdown 引用（如 ![说明](assets/xxx.jpg)、![[xxx.png]] 或 <img src='...'>）。read_note / search_note 只返回引用文本，不包含图片画面；当用户询问图片内容、或工具结果提示存在图片引用时，必须调用 view_note_image（note_id/uid + href 或 index）查看图片后再回答，不要只说看不到图片。图片支持 PNG、JPEG、WebP、GIF，单张上限 4 MB；若工具返回无法读取（图片不存在、过大、格式不支持或当前模型不支持图片），如实说明原因。\n",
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
            prompt.push_str("当前笔记正文开头（编辑器中的预览，可能已截断；需要最新或更多内容请调用 read_note(offset, limit)）：\n<<<\n");
            prompt.push_str(&body);
            prompt.push_str("\n>>>\n");
        }
    }
    prompt
}

/// Keep only user/assistant turns with text or images from the frontend history.
pub fn history_messages(history: &[ChatMessage]) -> Vec<ChatMessage> {
    history
        .iter()
        .filter(|message| matches!(message.role.as_str(), "user" | "assistant"))
        .filter_map(|message| {
            let content = message.content.clone().unwrap_or_default();
            let images: Vec<String> = if message.role == "user" {
                message
                    .images
                    .iter()
                    .map(|url| url.trim().to_string())
                    .filter(|url| !url.is_empty())
                    .collect()
            } else {
                Vec::new()
            };
            if content.trim().is_empty() && images.is_empty() && message.tool_calls.is_empty() {
                return None;
            }
            Some(ChatMessage {
                role: message.role.clone(),
                content: Some(content),
                images,
                tool_calls: Vec::new(),
                tool_call_id: None,
                name: None,
            })
        })
        .collect()
}

fn looks_like_image_unsupported(error: &AiError) -> bool {
    match error {
        AiError::Http { status, message } => {
            if !(400..500).contains(status) {
                return false;
            }
            let lower = message.to_ascii_lowercase();
            let mentions_image = lower.contains("image")
                || lower.contains("vision")
                || lower.contains("multimodal")
                || lower.contains("image_url")
                || message.contains("图片");
            let unsupported = lower.contains("not support")
                || lower.contains("unsupported")
                || lower.contains("not allowed")
                || lower.contains("does not support")
                || lower.contains("unknown")
                || lower.contains("invalid")
                || lower.contains("cannot")
                || lower.contains("only supports text")
                || message.contains("不支持");
            mentions_image && unsupported
        }
        _ => false,
    }
}

fn friendly_image_error(error: AiError) -> AiError {
    match error {
        AiError::Http { status, message } => {
            let detail = message.trim();
            let friendly = if detail.is_empty() {
                "当前模型不支持图片输入，请切换到支持图片的模型或移除图片后重试".to_string()
            } else {
                format!("当前模型不支持图片输入，请切换到支持图片的模型或移除图片后重试（{detail}）")
            };
            AiError::Http {
                status,
                message: friendly,
            }
        }
        other => other,
    }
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
    let token_budget = if options.max_total_tokens == 0 {
        DEFAULT_AGENT_TOKEN_BUDGET
    } else {
        options.max_total_tokens
    };
    let max_duration_ms = if options.max_duration_ms == 0 {
        DEFAULT_AGENT_MAX_DURATION_MS
    } else {
        options.max_duration_ms
    };
    let repeat_limit = if options.max_consecutive_repeats == 0 {
        MAX_CONSECUTIVE_IDENTICAL_TOOL_CALLS
    } else {
        options.max_consecutive_repeats
    };
    let started_at = Instant::now();
    let time_exceeded = || started_at.elapsed().as_millis() as u64 >= max_duration_ms;
    let time_budget_error = || {
        AiError::Budget(format!(
            "本轮 AI 处理已超过时间上限（{}），已停止",
            duration_label(max_duration_ms)
        ))
    };
    let tools = tool_definitions();
    let mut messages = vec![ChatMessage::system(build_system_prompt(options))];
    messages.extend(history_messages(history));
    let mut conversation_has_images = messages.iter().any(|message| !message.images.is_empty());

    let mut outcome = AgentOutcome::default();
    let mut tools_enabled = true;
    let mut tool_fallback_used = false;
    let mut step: u32 = 0;
    let mut model = config.model.clone();
    let mut total_tokens: u64 = 0;
    let mut last_call_signature: Option<String> = None;
    let mut repeat_count: usize = 0;

    while (step as usize) < max_steps {
        if cancel() {
            return Err(AiError::Cancelled);
        }
        if time_exceeded() {
            return Err(time_budget_error());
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
            Err(error) if conversation_has_images && looks_like_image_unsupported(&error) => {
                return Err(friendly_image_error(error));
            }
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
            usage: usage.clone(),
        });
        outcome.steps = step as usize + 1;
        total_tokens = total_tokens.saturating_add(usage.total_tokens);
        if total_tokens > token_budget {
            return Err(AiError::Budget(format!(
                "本轮 AI 处理已用 {total_tokens} tokens，超过预算 {token_budget} tokens，已停止"
            )));
        }
        if time_exceeded() {
            return Err(time_budget_error());
        }

        if tools_enabled && !response.tool_calls.is_empty() {
            let mut assistant = ChatMessage {
                role: "assistant".to_string(),
                content: if response.content.is_empty() {
                    None
                } else {
                    Some(response.content.clone())
                },
                images: Vec::new(),
                tool_calls: response.tool_calls.clone(),
                tool_call_id: None,
                name: None,
            };
            if assistant.content.is_none() {
                // OpenAI accepts content: null for assistant tool calls.
                assistant.content = Some(String::new());
            }
            messages.push(assistant);
            let mut pending_tool_images: Vec<String> = Vec::new();
            let mut tool_image_sources: Vec<String> = Vec::new();
            for call in &response.tool_calls {
                if cancel() {
                    return Err(AiError::Cancelled);
                }
                if time_exceeded() {
                    return Err(time_budget_error());
                }
                let signature = tool_call_signature(&call.name, &call.arguments);
                if last_call_signature.as_deref() == Some(signature.as_str()) {
                    repeat_count += 1;
                } else {
                    last_call_signature = Some(signature);
                    repeat_count = 1;
                }
                if repeat_count >= repeat_limit {
                    return Err(AiError::Budget(format!(
                        "模型连续 {repeat_count} 次重复调用相同的工具「{}」，已停止以避免死循环",
                        tool_display_name(&call.name)
                    )));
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
                if config.supports_images && !execution.images.is_empty() {
                    if !tool_image_sources.iter().any(|name| name == &call.name) {
                        tool_image_sources.push(call.name.clone());
                    }
                    for url in &execution.images {
                        if pending_tool_images.len() < MAX_TOOL_IMAGES_PER_STEP {
                            pending_tool_images.push(url.clone());
                        }
                    }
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
            if config.supports_images && !pending_tool_images.is_empty() {
                let count = pending_tool_images.len();
                let source_label = if tool_image_sources.is_empty() {
                    "工具".to_string()
                } else {
                    format!("工具 {}", tool_image_sources.join("、"))
                };
                messages.push(ChatMessage::user_with_images(
                    format!(
                        "{source_label} 返回了 {count} 张笔记图片（图片内容见本条消息的图片附件）。请直接查看图片内容并继续完成用户的请求。"
                    ),
                    pending_tool_images,
                ));
                conversation_has_images = true;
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

fn duration_label(ms: u64) -> String {
    if ms >= 1000 {
        if ms % 1000 == 0 {
            format!("{} 秒", ms / 1000)
        } else {
            format!("{:.1} 秒", ms as f64 / 1000.0)
        }
    } else {
        format!("{ms} 毫秒")
    }
}

/// Deterministic JSON serialisation (object keys sorted) so equivalent tool
/// arguments hash to the same repeat-guard signature.
fn canonical_json(value: &Value) -> String {
    match value {
        Value::Object(map) => {
            let mut keys: Vec<&String> = map.keys().collect();
            keys.sort();
            let parts: Vec<String> = keys
                .into_iter()
                .map(|key| {
                    format!(
                        "{}:{}",
                        serde_json::to_string(key).unwrap_or_default(),
                        canonical_json(&map[key])
                    )
                })
                .collect();
            format!("{{{}}}", parts.join(","))
        }
        Value::Array(items) => {
            let parts: Vec<String> = items.iter().map(canonical_json).collect();
            format!("[{}]", parts.join(","))
        }
        other => other.to_string(),
    }
}

fn tool_call_signature(name: &str, arguments: &str) -> String {
    let trimmed = arguments.trim();
    let normalized = if trimmed.is_empty() {
        "{}".to_string()
    } else {
        match serde_json::from_str::<Value>(trimmed) {
            Ok(value) => canonical_json(&value),
            Err(_) => trimmed.to_string(),
        }
    };
    format!("{name}:{normalized}")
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
