//! AI assistant core: provider config, OpenAI-compatible protocol parsing,
//! Rust-side note tools, the tool-calling agent loop, usage accounting and
//! synced preferences.
//!
//! Everything here is pure (no HTTP client, no Tauri types) so the desktop
//! command layer can inject an HTTPS transport and tests can script a mock.

pub mod agent;
pub mod config;
pub mod images;
pub mod preferences;
pub mod protocol;
pub mod tools;
pub mod usage;

pub use agent::{
    build_system_prompt, context_length_for, estimate_tokens, history_messages, run_agent,
    run_agent_with_runner, today_utc, AgentEvent, AgentOptions, AgentOutcome, AiError,
    ChatTransport, NoteContext, RequestUsage, DEFAULT_AGENT_MAX_DURATION_MS,
    DEFAULT_AGENT_TOKEN_BUDGET, MAX_AGENT_STEPS, MAX_CONSECUTIVE_IDENTICAL_TOOL_CALLS,
};
pub use config::{
    chat_completions_url, default_models_for_provider, infer_model_capabilities, models_url,
    normalize_base_url, parse_error_body, parse_models_payload, AiConfig, ModelCapability,
    ModelInfo, DEEPSEEK_BASE_URL, DEFAULT_MODEL, MAX_CONTEXT_LENGTH, PROVIDER_CUSTOM,
    PROVIDER_DEEPSEEK,
};
pub use preferences::{
    load_preferences, merge_preferences, now_iso_utc, preferences_path, save_preferences,
    EditorPreferences, Preferences,
};
pub use images::{
    base64_encode, extract_image_targets, image_data_url, normalized_image_mime, NOTE_IMAGE_MAX_BYTES,
    NOTE_IMAGE_MAX_PER_CALL,
};
pub use protocol::{
    build_chat_body, parse_chat_response, parse_sse_data, sse_data_from_line, sse_error_message,
    validate_image_data_url, ChatMessage, ChatResponse, SseAccumulator, SseDelta, SseEvent,
    ToolCall, ToolCallDelta, Usage, MAX_IMAGES_PER_MESSAGE, MAX_IMAGE_DATA_URL_CHARS,
};
pub use tools::{
    execute_tool, execute_tool_with_options, note_markdown, tool_definitions, tool_display_name,
    ToolExecution, READ_NOTE_DEFAULT_LINES, READ_NOTE_MAX_LINES, SEARCH_NOTE_MAX_MATCHES,
};
pub use usage::{
    now_ms, record_usage, usage_summary, DailyUsage, ModelUsage, UsageRecord, UsageSummary,
    UsageTotals,
};
