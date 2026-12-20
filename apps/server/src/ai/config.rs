//! AI provider configuration, endpoint normalisation and model metadata.
//!
//! Mirrors `znotes_core::ai::config` so a configuration saved on the desktop
//! and carried inside the account vault snapshot (`preferences.ai`) behaves
//! identically when the server calls the provider on behalf of the browser
//! AI assistant. The assistant speaks the OpenAI-compatible
//! `/chat/completions` and `/models` protocol; DeepSeek's official API is the
//! built-in default and a custom provider is any other OpenAI-compatible base
//! URL.
//!
//! `api_key` is the only secret in [`AiConfig`]. It is stored in the account's
//! own snapshot (account-scoped) and is never returned to the frontend: the
//! RPC layer hands out a masked view (`api_key_set` / `api_key_hint`).

use serde::{Deserialize, Serialize};
use serde_json::Value;

/// Stable provider id for the built-in DeepSeek preset.
pub const PROVIDER_DEEPSEEK: &str = "deepseek";
/// Stable provider id for a custom OpenAI-compatible endpoint.
pub const PROVIDER_CUSTOM: &str = "custom";
/// DeepSeek's official OpenAI-compatible base URL.
pub const DEEPSEEK_BASE_URL: &str = "https://api.deepseek.com";
/// Default model used when the user has not picked one.
pub const DEFAULT_MODEL: &str = "deepseek-chat";
/// Default context window assumed for unknown models (tokens).
pub const DEFAULT_CONTEXT_LENGTH: u32 = 65_536;
/// Upper bound for a manually entered context length.
pub const MAX_CONTEXT_LENGTH: u32 = 10_000_000;

/// Built-in model ids offered when `/models` is unavailable (DeepSeek's
/// official API does not always expose a model-list endpoint).
pub const DEEPSEEK_FALLBACK_MODELS: &[&str] = &["deepseek-chat", "deepseek-reasoner"];

/// One AI provider configuration (persisted inside the synced vault snapshot
/// preferences and shared with the desktop client).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct AiConfig {
    /// `deepseek` (built-in preset) or `custom`.
    pub provider: String,
    /// OpenAI-compatible base URL (without `/chat/completions`).
    pub base_url: String,
    /// API key sent as `Authorization: Bearer …`.
    pub api_key: String,
    /// Model id sent in the request body.
    pub model: String,
    /// Context window in tokens (inferred from the model catalogue or manual).
    pub context_length: Option<u32>,
    /// Whether the selected model accepts image inputs.
    pub supports_images: bool,
    /// Optional sampling temperature (`None` = provider default).
    pub temperature: Option<f64>,
    /// When this configuration last changed (ISO-8601 UTC), for sync merges.
    pub updated_at: String,
}

impl Default for AiConfig {
    fn default() -> Self {
        Self {
            provider: PROVIDER_DEEPSEEK.to_string(),
            base_url: DEEPSEEK_BASE_URL.to_string(),
            api_key: String::new(),
            model: DEFAULT_MODEL.to_string(),
            context_length: Some(DEFAULT_CONTEXT_LENGTH),
            supports_images: false,
            temperature: None,
            updated_at: String::new(),
        }
    }
}

impl AiConfig {
    /// Normalise provider ids, URLs, model ids and bounds in place.
    pub fn normalize(&mut self) {
        let provider = self.provider.trim().to_ascii_lowercase();
        self.provider = if provider == PROVIDER_CUSTOM {
            PROVIDER_CUSTOM.to_string()
        } else {
            PROVIDER_DEEPSEEK.to_string()
        };
        let trimmed_url = self.base_url.trim();
        if trimmed_url.is_empty() {
            self.base_url = if self.provider == PROVIDER_DEEPSEEK {
                DEEPSEEK_BASE_URL.to_string()
            } else {
                String::new()
            };
        } else {
            self.base_url = normalize_base_url(trimmed_url);
        }
        self.api_key = self.api_key.trim().to_string();
        self.model = self.model.trim().to_string();
        if self.model.is_empty() {
            self.model = if self.provider == PROVIDER_DEEPSEEK {
                DEFAULT_MODEL.to_string()
            } else {
                String::new()
            };
        }
        self.context_length = self
            .context_length
            .map(|value| value.clamp(1024, MAX_CONTEXT_LENGTH));
        if let Some(temp) = self.temperature {
            if !temp.is_finite() {
                self.temperature = None;
            } else {
                self.temperature = Some(temp.clamp(0.0, 2.0));
            }
        }
    }

    /// A normalised copy of this configuration.
    pub fn normalized(mut self) -> Self {
        self.normalize();
        self
    }

    /// Whether a chat request can be attempted (key + model + URL present).
    pub fn is_configured(&self) -> bool {
        !self.api_key.trim().is_empty()
            && !self.model.trim().is_empty()
            && !self.base_url.trim().is_empty()
    }

    /// Full URL of the chat-completions endpoint.
    pub fn chat_completions_url(&self) -> String {
        chat_completions_url(&self.base_url)
    }

    /// Full URL of the model-list endpoint.
    pub fn models_url(&self) -> String {
        models_url(&self.base_url)
    }

    /// Masked hint for the API key (never the key itself), e.g. `••••abcd`.
    pub fn api_key_hint(&self) -> String {
        let key = self.api_key.trim();
        if key.is_empty() {
            return String::new();
        }
        let tail: String = key
            .chars()
            .rev()
            .take(4)
            .collect::<Vec<_>>()
            .into_iter()
            .rev()
            .collect();
        if key.chars().count() <= 4 {
            "••••".to_string()
        } else {
            format!("••••{tail}")
        }
    }
}

/// Normalise an OpenAI-compatible base URL: trim, drop a trailing slash, strip
/// a pasted `/chat/completions` or `/models` suffix, and add `https://` when
/// the scheme is missing.
pub fn normalize_base_url(raw: &str) -> String {
    let mut url = raw.trim().trim_end_matches('/').to_string();
    for suffix in ["/chat/completions", "/models"] {
        if url.len() > suffix.len() && url.ends_with(suffix) {
            url.truncate(url.len() - suffix.len());
        }
    }
    if !url.is_empty() && !url.starts_with("http://") && !url.starts_with("https://") {
        url = format!("https://{url}");
    }
    url.trim_end_matches('/').to_string()
}

/// `{base}/chat/completions`, accepting a base that already ends with it.
pub fn chat_completions_url(base: &str) -> String {
    let trimmed = base.trim().trim_end_matches('/');
    if trimmed.ends_with("/chat/completions") {
        trimmed.to_string()
    } else {
        format!("{trimmed}/chat/completions")
    }
}

/// `{base}/models`, accepting a base that already ends with `/models`.
pub fn models_url(base: &str) -> String {
    let trimmed = base.trim().trim_end_matches('/');
    if trimmed.ends_with("/models") {
        trimmed.to_string()
    } else {
        format!("{trimmed}/models")
    }
}

/// One model offered by a provider, enriched with inferred capabilities.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ModelInfo {
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub owned_by: Option<String>,
    pub context_length: Option<u32>,
    pub supports_images: bool,
    /// Where the capability values came from: `server` (reported by the
    /// provider), `inferred` (built-in catalogue) or `unknown`.
    pub capability_source: String,
}

/// Capabilities inferred for a model id.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ModelCapability {
    pub context_length: Option<u32>,
    pub supports_images: bool,
}

/// Lower-case the id and strip a provider prefix such as `openai/` or
/// `models/`.
fn canonical_model_id(id: &str) -> String {
    let lower = id.trim().to_ascii_lowercase();
    let lower = lower.rsplit('/').next().unwrap_or(&lower);
    lower.to_string()
}

/// Infer context window and image support from a model id using the built-in
/// catalogue. Unknown models return `None` / `false` so the user can fill in
/// (or keep) values manually.
pub fn infer_model_capabilities(model_id: &str) -> ModelCapability {
    let id = canonical_model_id(model_id);
    let none = ModelCapability {
        context_length: None,
        supports_images: false,
    };
    if id.is_empty() {
        return none;
    }

    // DeepSeek (official preset): 64K context, text only.
    if id.starts_with("deepseek") {
        return ModelCapability {
            context_length: Some(65_536),
            supports_images: false,
        };
    }

    // OpenAI GPT-4o / GPT-4.1 / o-series / GPT-5: vision-capable.
    if id.starts_with("gpt-4o")
        || id.starts_with("chatgpt-4o")
        || id.starts_with("gpt-4.1")
        || id.starts_with("gpt-4.5")
        || id.starts_with("gpt-5")
    {
        return ModelCapability {
            context_length: Some(if id.starts_with("gpt-4.1") || id.starts_with("gpt-5") {
                1_047_576
            } else {
                128_000
            }),
            supports_images: true,
        };
    }
    if id.starts_with("o1") || id.starts_with("o3") || id.starts_with("o4") {
        return ModelCapability {
            context_length: Some(200_000),
            supports_images: true,
        };
    }
    if id.starts_with("gpt-4") || id.starts_with("gpt-3.5") {
        return ModelCapability {
            context_length: Some(if id.starts_with("gpt-3.5") {
                16_385
            } else {
                8_192
            }),
            supports_images: false,
        };
    }

    // Anthropic Claude (3.x / 4.x): 200K, vision.
    if id.starts_with("claude") {
        return ModelCapability {
            context_length: Some(200_000),
            supports_images: true,
        };
    }

    // Google Gemini: long context, vision.
    if id.starts_with("gemini") {
        return ModelCapability {
            context_length: Some(1_000_000),
            supports_images: true,
        };
    }

    // Qwen / Tongyi: VL variants accept images.
    if id.starts_with("qwen") {
        let vision = id.contains("vl") || id.contains("omni");
        let context = if id.starts_with("qwen-turbo") || id.starts_with("qwen-plus") {
            131_072
        } else if id.contains("long") {
            1_000_000
        } else {
            32_768
        };
        return ModelCapability {
            context_length: Some(context),
            supports_images: vision,
        };
    }

    // Zhipu GLM: 4V accepts images.
    if id.starts_with("glm") {
        return ModelCapability {
            context_length: Some(128_000),
            supports_images: id.contains("4v") || id.contains("v"),
        };
    }

    // Moonshot / Kimi: `moonshot-v1-8k/32k/128k`, `kimi-latest`, vision on -vision.
    if id.starts_with("moonshot") || id.starts_with("kimi") {
        let context = if id.contains("8k") {
            8_192
        } else if id.contains("32k") {
            32_768
        } else {
            128_000
        };
        return ModelCapability {
            context_length: Some(context),
            supports_images: id.contains("vision") || id.contains("vl"),
        };
    }

    // Meta Llama (text), including llama-4 vision variants.
    if id.starts_with("llama") {
        return ModelCapability {
            context_length: Some(
                if id.contains("3.1") || id.contains("3.2") || id.contains("3.3") || id.contains("4") {
                    128_000
                } else {
                    8_192
                },
            ),
            supports_images: id.contains("vision") || id.contains("llama-4"),
        };
    }

    // Mistral / Mixtral.
    if id.starts_with("mistral") || id.starts_with("mixtral") || id.starts_with("pixtral") {
        return ModelCapability {
            context_length: Some(128_000),
            supports_images: id.starts_with("pixtral"),
        };
    }

    // Other common vision models.
    if id.contains("llava")
        || id.contains("internvl")
        || id.contains("minicpm-v")
        || id.contains("phi-4-multimodal")
        || id.contains("vision")
        || id.contains("vl")
    {
        return ModelCapability {
            context_length: Some(32_768),
            supports_images: true,
        };
    }

    none
}

/// Parse a `GET /models` JSON payload into model entries.
///
/// Accepts the OpenAI shape `{ "data": [{ "id": "…", "owned_by": "…" }] }`
/// and, defensively, a bare array or `{ "models": [...] }`. Optional
/// capability fields some providers expose are read when present; missing
/// values are inferred from the model id.
pub fn parse_models_payload(payload: &Value) -> Vec<ModelInfo> {
    let list = payload
        .get("data")
        .and_then(Value::as_array)
        .or_else(|| payload.get("models").and_then(Value::as_array))
        .or_else(|| payload.as_array());
    let Some(list) = list else {
        return Vec::new();
    };
    let mut models = Vec::new();
    let mut seen = std::collections::HashSet::new();
    for entry in list {
        let (id, owned_by, reported_context, reported_vision) = match entry {
            Value::String(id) => (id.trim().to_string(), None, None, None),
            Value::Object(map) => {
                let id = map
                    .get("id")
                    .or_else(|| map.get("name"))
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .trim()
                    .to_string();
                let owned_by = map
                    .get("owned_by")
                    .and_then(Value::as_str)
                    .map(str::to_string);
                let context = map
                    .get("context_length")
                    .or_else(|| map.get("context_window"))
                    .or_else(|| map.get("max_context_length"))
                    .or_else(|| map.get("max_input_tokens"))
                    .and_then(|value| {
                        value
                            .as_u64()
                            .or_else(|| value.as_str().and_then(|text| text.parse::<u64>().ok()))
                    })
                    .map(|value| value.min(u64::from(MAX_CONTEXT_LENGTH)) as u32);
                let vision = map
                    .get("supports_images")
                    .or_else(|| map.get("supports_vision"))
                    .or_else(|| map.get("vision"))
                    .and_then(Value::as_bool)
                    .or_else(|| {
                        map.get("capabilities")
                            .and_then(|caps| caps.get("vision").or_else(|| caps.get("image_input")))
                            .and_then(Value::as_bool)
                    });
                (id, owned_by, context, vision)
            }
            _ => continue,
        };
        if id.is_empty() || !seen.insert(id.clone()) {
            continue;
        }
        let inferred = infer_model_capabilities(&id);
        let context_length = reported_context.or(inferred.context_length);
        let supports_images = reported_vision.unwrap_or(inferred.supports_images);
        let capability_source = if reported_context.is_some() || reported_vision.is_some() {
            "server".to_string()
        } else if inferred.context_length.is_some() || inferred.supports_images {
            "inferred".to_string()
        } else {
            "unknown".to_string()
        };
        models.push(ModelInfo {
            id,
            owned_by,
            context_length,
            supports_images,
            capability_source,
        });
    }
    models.sort_by(|a, b| a.id.cmp(&b.id));
    models
}

/// Built-in models shown when a provider's `/models` endpoint is unavailable.
pub fn default_models_for_provider(provider: &str) -> Vec<ModelInfo> {
    let ids: &[&str] = if provider.trim().eq_ignore_ascii_case(PROVIDER_CUSTOM) {
        &[]
    } else {
        DEEPSEEK_FALLBACK_MODELS
    };
    ids.iter()
        .map(|id| {
            let inferred = infer_model_capabilities(id);
            ModelInfo {
                id: (*id).to_string(),
                owned_by: Some("deepseek".to_string()),
                context_length: inferred.context_length,
                supports_images: inferred.supports_images,
                capability_source: "inferred".to_string(),
            }
        })
        .collect()
}

/// Extract a human-readable error message from an OpenAI-style error body.
pub fn parse_error_body(body: &str) -> String {
    if let Ok(value) = serde_json::from_str::<Value>(body) {
        if let Some(message) = value
            .get("error")
            .and_then(|error| error.get("message").or_else(|| error.as_str().map(|_| error)))
            .and_then(Value::as_str)
        {
            if !message.trim().is_empty() {
                return message.trim().to_string();
            }
        }
        if let Some(message) = value.get("message").and_then(Value::as_str) {
            if !message.trim().is_empty() {
                return message.trim().to_string();
            }
        }
    }
    let trimmed = body.trim();
    if trimmed.is_empty() {
        String::new()
    } else {
        trimmed.chars().take(300).collect()
    }
}
