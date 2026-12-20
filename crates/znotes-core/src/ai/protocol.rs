//! OpenAI-compatible chat protocol: request building, response parsing and
//! server-sent-event (SSE) streaming assembly.
//!
//! Kept free of HTTP so the agent loop can be tested with a mock transport.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::config::AiConfig;

/* -------------------------------------------------------------------------- */
/* Wire types                                                                  */
/* -------------------------------------------------------------------------- */

/// One function/tool call requested by the model.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ToolCall {
    pub id: String,
    pub name: String,
    /// Raw JSON argument string as sent by the model (may be empty or `{}`).
    pub arguments: String,
}

impl ToolCall {
    /// Parse the argument JSON, falling back to an empty object.
    pub fn parsed_arguments(&self) -> Value {
        let trimmed = self.arguments.trim();
        if trimmed.is_empty() {
            return json!({});
        }
        serde_json::from_str::<Value>(trimmed).unwrap_or_else(|_| json!({}))
    }
}

/// Token accounting reported by the provider for one request.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
pub struct Usage {
    #[serde(default)]
    pub prompt_tokens: u64,
    #[serde(default)]
    pub completion_tokens: u64,
    #[serde(default)]
    pub total_tokens: u64,
}

impl Usage {
    /// Fill `total_tokens` when a provider omits it.
    pub fn normalized(mut self) -> Self {
        if self.total_tokens == 0 {
            self.total_tokens = self.prompt_tokens.saturating_add(self.completion_tokens);
        }
        self
    }
}

/// One chat message in the OpenAI wire shape.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
pub struct ChatMessage {
    /// `system` | `user` | `assistant` | `tool`.
    pub role: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub content: Option<String>,
    /// Image data URLs attached to a user message (`data:image/...;base64,...`).
    /// Sent as OpenAI-compatible multimodal `content` parts.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub images: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub tool_calls: Vec<ToolCall>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool_call_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
}

impl ChatMessage {
    pub fn system(content: impl Into<String>) -> Self {
        Self {
            role: "system".to_string(),
            content: Some(content.into()),
            ..Self::default()
        }
    }

    pub fn user(content: impl Into<String>) -> Self {
        Self {
            role: "user".to_string(),
            content: Some(content.into()),
            ..Self::default()
        }
    }

    /// User message with optional images (data URLs) sent as multimodal
    /// `content` parts.
    pub fn user_with_images(content: impl Into<String>, images: Vec<String>) -> Self {
        Self {
            role: "user".to_string(),
            content: Some(content.into()),
            images,
            ..Self::default()
        }
    }

    pub fn assistant(content: impl Into<String>) -> Self {
        Self {
            role: "assistant".to_string(),
            content: Some(content.into()),
            ..Self::default()
        }
    }

    pub fn tool(tool_call_id: impl Into<String>, name: impl Into<String>, content: impl Into<String>) -> Self {
        Self {
            role: "tool".to_string(),
            content: Some(content.into()),
            tool_call_id: Some(tool_call_id.into()),
            name: Some(name.into()),
            ..Self::default()
        }
    }
}

impl ChatMessage {
    /// Convert to the OpenAI JSON shape (assistant tool calls use the nested
    /// `function` object).
    pub fn to_wire(&self) -> Value {
        let mut object = serde_json::Map::new();
        object.insert("role".to_string(), Value::String(self.role.clone()));
        if !self.images.is_empty() {
            // OpenAI-compatible multimodal content: text part (when present)
            // followed by one `image_url` part per attached image.
            let mut parts: Vec<Value> = Vec::new();
            if let Some(content) = self.content.as_ref().filter(|text| !text.is_empty()) {
                parts.push(json!({ "type": "text", "text": content }));
            }
            for url in &self.images {
                parts.push(json!({
                    "type": "image_url",
                    "image_url": { "url": url },
                }));
            }
            object.insert("content".to_string(), Value::Array(parts));
        } else if let Some(content) = &self.content {
            object.insert("content".to_string(), Value::String(content.clone()));
        } else if self.role != "assistant" || self.tool_calls.is_empty() {
            object.insert("content".to_string(), Value::String(String::new()));
        } else {
            object.insert("content".to_string(), Value::Null);
        }
        if !self.tool_calls.is_empty() {
            let calls: Vec<Value> = self
                .tool_calls
                .iter()
                .map(|call| {
                    json!({
                        "id": call.id,
                        "type": "function",
                        "function": { "name": call.name, "arguments": call.arguments },
                    })
                })
                .collect();
            object.insert("tool_calls".to_string(), Value::Array(calls));
        }
        if let Some(id) = &self.tool_call_id {
            object.insert("tool_call_id".to_string(), Value::String(id.clone()));
        }
        if let Some(name) = &self.name {
            object.insert("name".to_string(), Value::String(name.clone()));
        }
        Value::Object(object)
    }
}

/// Parsed result of one chat-completions call.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
pub struct ChatResponse {
    #[serde(default)]
    pub content: String,
    #[serde(default)]
    pub reasoning: String,
    #[serde(default)]
    pub tool_calls: Vec<ToolCall>,
    #[serde(default)]
    pub usage: Usage,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub finish_reason: Option<String>,
}

/* -------------------------------------------------------------------------- */
/* Request building                                                            */
/* -------------------------------------------------------------------------- */

/// Build the chat-completions request body.
///
/// `tools` is the OpenAI `tools` array (`None` omits the field, which is the
/// fallback for models that do not support function calling).
pub fn build_chat_body(
    config: &AiConfig,
    messages: &[ChatMessage],
    tools: Option<&[Value]>,
    stream: bool,
) -> Value {
    let mut body = serde_json::Map::new();
    body.insert("model".to_string(), Value::String(config.model.clone()));
    body.insert(
        "messages".to_string(),
        Value::Array(messages.iter().map(ChatMessage::to_wire).collect()),
    );
    if let Some(tools) = tools.filter(|list| !list.is_empty()) {
        body.insert("tools".to_string(), Value::Array(tools.to_vec()));
        body.insert("tool_choice".to_string(), Value::String("auto".to_string()));
    }
    if stream {
        body.insert("stream".to_string(), Value::Bool(true));
        // Ask OpenAI-compatible servers to include the final usage chunk.
        body.insert(
            "stream_options".to_string(),
            json!({ "include_usage": true }),
        );
    }
    if let Some(temp) = config.temperature {
        if temp.is_finite() {
            body.insert("temperature".to_string(), json!(temp));
        }
    }
    Value::Object(body)
}

/// Maximum images accepted on one chat message.
pub const MAX_IMAGES_PER_MESSAGE: usize = 4;
/// Maximum length (characters) of one image data URL. Keeps requests bounded
/// while allowing typical screenshots/photos after client-side compression.
pub const MAX_IMAGE_DATA_URL_CHARS: usize = 4_000_000;

/// Validate one image data URL (`data:image/png|jpeg|webp|gif;base64,...`).
pub fn validate_image_data_url(data_url: &str) -> Result<(), String> {
    let trimmed = data_url.trim();
    if trimmed.is_empty() {
        return Err("图片数据为空".to_string());
    }
    if trimmed.len() > MAX_IMAGE_DATA_URL_CHARS {
        return Err("图片过大（压缩后仍超过限制）".to_string());
    }
    let Some(rest) = trimmed.strip_prefix("data:") else {
        return Err("图片数据格式无效，请重新选择图片".to_string());
    };
    let Some((meta, payload)) = rest.split_once(',') else {
        return Err("图片数据格式无效，请重新选择图片".to_string());
    };
    let mut pieces = meta.split(';');
    let mime = pieces.next().unwrap_or("").trim().to_ascii_lowercase();
    let is_base64 = pieces.any(|piece| piece.trim().eq_ignore_ascii_case("base64"));
    if !matches!(
        mime.as_str(),
        "image/png" | "image/jpeg" | "image/jpg" | "image/webp" | "image/gif"
    ) {
        return Err("只支持 PNG、JPEG、WebP、GIF 图片".to_string());
    }
    if !is_base64 {
        return Err("图片数据格式无效，请重新选择图片".to_string());
    }
    if payload.trim().is_empty()
        || !payload
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '+' | '/' | '=' | '\r' | '\n'))
    {
        return Err("图片数据格式无效，请重新选择图片".to_string());
    }
    Ok(())
}

/* -------------------------------------------------------------------------- */
/* Non-streaming response parsing                                              */
/* -------------------------------------------------------------------------- */

fn parse_tool_calls(value: Option<&Value>) -> Vec<ToolCall> {
    let Some(Value::Array(list)) = value else {
        return Vec::new();
    };
    let mut calls = Vec::new();
    for (index, entry) in list.iter().enumerate() {
        let Some(object) = entry.as_object() else {
            continue;
        };
        let id = object
            .get("id")
            .and_then(Value::as_str)
            .filter(|id| !id.is_empty())
            .map(str::to_string)
            .unwrap_or_else(|| format!("call_{index}"));
        let function = object.get("function");
        let name = function
            .and_then(|f| f.get("name"))
            .and_then(Value::as_str)
            .or_else(|| object.get("name").and_then(Value::as_str))
            .unwrap_or("")
            .to_string();
        if name.is_empty() {
            continue;
        }
        let arguments = match function.and_then(|f| f.get("arguments")) {
            Some(Value::String(text)) => text.clone(),
            Some(Value::Null) | None => "{}".to_string(),
            Some(other) => other.to_string(),
        };
        calls.push(ToolCall {
            id,
            name,
            arguments,
        });
    }
    calls
}

fn parse_usage(value: Option<&Value>) -> Usage {
    let Some(object) = value.and_then(Value::as_object) else {
        return Usage::default();
    };
    let read = |keys: &[&str]| -> u64 {
        keys.iter()
            .find_map(|key| {
                object.get(*key).and_then(|value| {
                    value.as_u64().or_else(|| value.as_i64().map(|n| n.max(0) as u64))
                })
            })
            .unwrap_or(0)
    };
    Usage {
        prompt_tokens: read(&["prompt_tokens", "input_tokens"]),
        completion_tokens: read(&["completion_tokens", "output_tokens"]),
        total_tokens: read(&["total_tokens"]),
    }
    .normalized()
}

/// Parse a non-streaming `POST /chat/completions` response body.
pub fn parse_chat_response(payload: &Value) -> Result<ChatResponse, String> {
    if let Some(error) = payload.get("error") {
        let message = error
            .get("message")
            .and_then(Value::as_str)
            .unwrap_or("AI 服务返回了错误");
        return Err(message.to_string());
    }
    let choice = payload
        .get("choices")
        .and_then(Value::as_array)
        .and_then(|choices| choices.first())
        .ok_or_else(|| "AI 响应缺少 choices".to_string())?;
    let message = choice.get("message").unwrap_or(&Value::Null);
    let content = match message.get("content") {
        Some(Value::String(text)) => text.clone(),
        Some(Value::Array(parts)) => parts
            .iter()
            .filter_map(|part| {
                part.get("text")
                    .and_then(Value::as_str)
                    .or_else(|| part.as_str())
            })
            .collect::<Vec<_>>()
            .join(""),
        _ => String::new(),
    };
    let reasoning = message
        .get("reasoning_content")
        .or_else(|| message.get("reasoning"))
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let tool_calls = parse_tool_calls(message.get("tool_calls"));
    let finish_reason = choice
        .get("finish_reason")
        .and_then(Value::as_str)
        .map(str::to_string);
    let model = payload
        .get("model")
        .and_then(Value::as_str)
        .map(str::to_string);
    Ok(ChatResponse {
        content,
        reasoning,
        tool_calls,
        usage: parse_usage(payload.get("usage")),
        model,
        finish_reason,
    })
}

/* -------------------------------------------------------------------------- */
/* SSE streaming                                                               */
/* -------------------------------------------------------------------------- */

/// One parsed `data:` payload from the SSE stream.
#[derive(Debug, Clone, PartialEq, Default)]
pub struct SseDelta {
    pub content: Option<String>,
    pub reasoning: Option<String>,
    pub tool_calls: Vec<ToolCallDelta>,
    pub usage: Option<Usage>,
    pub model: Option<String>,
    pub finish_reason: Option<String>,
}

/// Incremental tool-call fragment (OpenAI streams arguments in pieces).
#[derive(Debug, Clone, PartialEq, Default)]
pub struct ToolCallDelta {
    pub index: usize,
    pub id: Option<String>,
    pub name: Option<String>,
    pub arguments: Option<String>,
}

/// Result of parsing one SSE `data:` payload.
#[derive(Debug, Clone, PartialEq)]
pub enum SseEvent {
    /// `[DONE]` terminator.
    Done,
    /// A chunk carrying deltas and/or usage.
    Delta(SseDelta),
    /// A payload that carried nothing actionable.
    Ignore,
}

/// Extract the payload of an SSE `data:` line. Returns `None` for blank lines,
/// comments and other SSE fields (`event:`, `id:`, `retry:`).
pub fn sse_data_from_line(line: &str) -> Option<&str> {
    let trimmed = line.trim_end_matches(['\r', '\n']);
    let rest = trimmed.strip_prefix("data:")?;
    Some(rest.strip_prefix(' ').unwrap_or(rest))
}

/// Parse one SSE `data:` payload (JSON chunk or `[DONE]`).
pub fn parse_sse_data(data: &str) -> SseEvent {
    let trimmed = data.trim();
    if trimmed.is_empty() {
        return SseEvent::Ignore;
    }
    if trimmed == "[DONE]" {
        return SseEvent::Done;
    }
    let Ok(payload) = serde_json::from_str::<Value>(trimmed) else {
        return SseEvent::Ignore;
    };
    if payload.get("error").is_some() {
        // Surface provider errors as a delta with finish_reason? Better: the
        // caller checks `error` separately via `sse_error_message`.
        return SseEvent::Ignore;
    }
    let model = payload
        .get("model")
        .and_then(Value::as_str)
        .map(str::to_string);
    let usage = payload.get("usage").and_then(|value| {
        if value.is_null() {
            None
        } else {
            Some(parse_usage(Some(value)))
        }
    });
    let Some(choice) = payload
        .get("choices")
        .and_then(Value::as_array)
        .and_then(|choices| choices.first())
    else {
        // Usage-only final chunk (`choices: []`).
        if usage.is_some() || model.is_some() {
            return SseEvent::Delta(SseDelta {
                usage,
                model,
                ..SseDelta::default()
            });
        }
        return SseEvent::Ignore;
    };
    let delta = choice.get("delta").unwrap_or(&Value::Null);
    let content = delta
        .get("content")
        .and_then(Value::as_str)
        .filter(|text| !text.is_empty())
        .map(str::to_string);
    let reasoning = delta
        .get("reasoning_content")
        .or_else(|| delta.get("reasoning"))
        .and_then(Value::as_str)
        .filter(|text| !text.is_empty())
        .map(str::to_string);
    let mut tool_calls = Vec::new();
    if let Some(Value::Array(calls)) = delta.get("tool_calls") {
        for (position, call) in calls.iter().enumerate() {
            let index = call
                .get("index")
                .and_then(Value::as_u64)
                .map(|value| value as usize)
                .unwrap_or(position);
            let id = call
                .get("id")
                .and_then(Value::as_str)
                .filter(|id| !id.is_empty())
                .map(str::to_string);
            let function = call.get("function");
            let name = function
                .and_then(|f| f.get("name"))
                .and_then(Value::as_str)
                .filter(|name| !name.is_empty())
                .map(str::to_string);
            let arguments = function
                .and_then(|f| f.get("arguments"))
                .and_then(Value::as_str)
                .map(str::to_string);
            if id.is_some() || name.is_some() || arguments.is_some() {
                tool_calls.push(ToolCallDelta {
                    index,
                    id,
                    name,
                    arguments,
                });
            }
        }
    }
    let finish_reason = choice
        .get("finish_reason")
        .and_then(Value::as_str)
        .map(str::to_string);
    SseEvent::Delta(SseDelta {
        content,
        reasoning,
        tool_calls,
        usage,
        model,
        finish_reason,
    })
}

/// Extract a provider error message from an SSE error chunk, if any.
pub fn sse_error_message(data: &str) -> Option<String> {
    let value = serde_json::from_str::<Value>(data.trim()).ok()?;
    let error = value.get("error")?;
    let message = error
        .get("message")
        .and_then(Value::as_str)
        .or_else(|| error.as_str())
        .unwrap_or("AI 服务返回了错误");
    Some(message.to_string())
}

#[derive(Debug, Default)]
struct PartialToolCall {
    id: String,
    name: String,
    arguments: String,
}

/// Accumulates streamed chunks into one final [`ChatResponse`].
#[derive(Debug, Default)]
pub struct SseAccumulator {
    content: String,
    reasoning: String,
    tool_calls: BTreeMap<usize, PartialToolCall>,
    usage: Usage,
    model: Option<String>,
    finish_reason: Option<String>,
}

impl SseAccumulator {
    pub fn new() -> Self {
        Self::default()
    }

    /// Apply one parsed chunk and return the text/reasoning delta to show.
    pub fn apply(&mut self, delta: SseDelta) -> (Option<String>, Option<String>) {
        if let Some(model) = delta.model {
            self.model = Some(model);
        }
        if let Some(usage) = delta.usage {
            self.usage = usage.normalized();
        }
        if let Some(reason) = delta.finish_reason {
            self.finish_reason = Some(reason);
        }
        if let Some(reasoning) = &delta.reasoning {
            self.reasoning.push_str(reasoning);
        }
        if let Some(content) = &delta.content {
            self.content.push_str(content);
        }
        for call in delta.tool_calls {
            let entry = self.tool_calls.entry(call.index).or_default();
            if let Some(id) = call.id {
                if entry.id.is_empty() {
                    entry.id = id;
                }
            }
            if let Some(name) = call.name {
                entry.name.push_str(&name);
            }
            if let Some(arguments) = call.arguments {
                entry.arguments.push_str(&arguments);
            }
        }
        (delta.content, delta.reasoning)
    }

    /// Finish the stream and produce the assembled response.
    pub fn finish(self) -> ChatResponse {
        let tool_calls = self
            .tool_calls
            .into_iter()
            .filter(|(_, call)| !call.name.is_empty())
            .map(|(index, call)| ToolCall {
                id: if call.id.is_empty() {
                    format!("call_{index}")
                } else {
                    call.id
                },
                name: call.name,
                arguments: if call.arguments.trim().is_empty() {
                    "{}".to_string()
                } else {
                    call.arguments
                },
            })
            .collect();
        ChatResponse {
            content: self.content,
            reasoning: self.reasoning,
            tool_calls,
            usage: self.usage.normalized(),
            model: self.model,
            finish_reason: self.finish_reason,
        }
    }
}
