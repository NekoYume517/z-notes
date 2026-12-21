//! Blocking HTTPS transport for OpenAI-compatible providers (DeepSeek's
//! official API by default).
//!
//! Uses `ureq` with `rustls` + `ring` (pure Rust, bundled webpki roots) — the
//! same stack the desktop client uses — so `https://api.deepseek.com` and
//! custom endpoints work from the server too. The agent loop runs on a
//! dedicated blocking thread; callers await a channel of events.

use std::io::{BufRead, BufReader};
use std::time::Duration;

use serde_json::Value;

use super::agent::{AiError, ChatTransport};
use super::config::{parse_error_body, AiConfig};
use super::protocol::{
    parse_chat_response, parse_sse_data, sse_data_from_line, sse_error_message, ChatResponse,
    SseAccumulator, SseEvent,
};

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
        .user_agent("Z-Notes-Server/0.1 (AI assistant)")
        .build();
    ureq::Agent::new_with_config(config)
}

/// Global timeout for AI model requests (chat completions, summaries, model list).
pub const AI_REQUEST_TIMEOUT_SECS: u64 = 60;

fn http_agent() -> ureq::Agent {
    http_agent_with_timeout(Duration::from_secs(AI_REQUEST_TIMEOUT_SECS))
}

fn models_agent() -> ureq::Agent {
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
pub struct ServerTransport;

impl ChatTransport for ServerTransport {
    fn chat(
        &mut self,
        config: &AiConfig,
        body: &Value,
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
            if is_cancelled() {
                return Err(AiError::Cancelled);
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
        let payload: Value = serde_json::from_str(&text).map_err(|_| {
            AiError::Protocol(format!("AI 响应不是合法 JSON：{}", parse_error_body(&text)))
        })?;
        let response = parse_chat_response(&payload).map_err(AiError::Protocol)?;
        if !response.content.is_empty() && response.tool_calls.is_empty() {
            on_text(&response.content);
        }
        if !response.reasoning.is_empty() {
            on_reasoning(&response.reasoning);
        }
        Ok(response)
    }

    fn list_models(&mut self, config: &AiConfig) -> Result<Value, AiError> {
        // Trait method; models are read through `ServerTransport::list_models`.
        // See `ai/mod.rs` (`rpc_ai_list_models`) for the caller.
        let agent = models_agent();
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
        serde_json::from_str::<Value>(&text)
            .map_err(|error| AiError::Protocol(format!("模型列表不是合法 JSON：{error}")))
    }
}
