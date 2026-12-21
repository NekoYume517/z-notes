//! Device-local configuration for the local MCP channel.
//!
//! The config lives in `<vault>/.znotes/mcp.json`. It is deliberately separate
//! from the note database, Markdown files and the synced preferences snapshot:
//! the port, token, auth switch and read-only switch belong to this machine and
//! must never be exported, synced or written into notes.
//!
//! The endpoint only listens on loopback (`127.0.0.1`), so the bearer token is
//! optional by default (`require_auth: false`): requests without an
//! `Authorization` header (or with a stale one) are served normally. Users who
//! want token protection can turn on `require_auth`.
//!
//! ```json
//! {
//!   "enabled": false,
//!   "port": 3927,
//!   "token": "znmcp_…",
//!   "read_only": false,
//!   "require_auth": false
//! }
//! ```

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

/// Default loopback port for the MCP server.
pub const DEFAULT_MCP_PORT: u16 = 3927;
/// Lowest port the settings page accepts (avoids privileged ports).
pub const MCP_MIN_PORT: u16 = 1024;
/// Highest valid TCP port.
pub const MCP_MAX_PORT: u16 = 65535;
/// How many consecutive ports are tried when the preferred one is taken.
pub const MCP_PORT_FALLBACK_RANGE: u16 = 10;
/// Directory under the vault root that holds `.znotes` state.
pub const MCP_CONFIG_DIR: &str = ".znotes";
/// File name of the device-local MCP config.
pub const MCP_CONFIG_FILE: &str = "mcp.json";
/// Prefix of generated bearer tokens.
pub const MCP_TOKEN_PREFIX: &str = "znmcp_";
/// Random bytes behind a token (24 bytes -> 48 hex characters).
pub const MCP_TOKEN_BYTES: usize = 24;
/// Server name reported in `initialize`.
pub const MCP_SERVER_NAME: &str = "znotes";
/// Maximum request body accepted by the HTTP endpoint (4 MiB).
pub const MCP_MAX_BODY_BYTES: usize = 4 * 1024 * 1024;
/// Maximum request header block accepted (32 KiB).
pub const MCP_MAX_HEADER_BYTES: usize = 32 * 1024;
/// Per-request timeout for reading and answering a request.
pub const MCP_REQUEST_TIMEOUT_SECS: u64 = 20;
/// Maximum JSON-RPC messages in one batch request.
pub const MCP_MAX_BATCH: usize = 64;

/// Persisted device-local MCP settings.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct McpConfig {
    /// Whether the server should run when the vault is open.
    #[serde(default)]
    pub enabled: bool,
    /// Preferred loopback port.
    #[serde(default = "default_port")]
    pub port: u16,
    /// Bearer token used when `require_auth` is enabled (or sent voluntarily).
    #[serde(default)]
    pub token: String,
    /// When true, mutating tools are rejected.
    #[serde(default)]
    pub read_only: bool,
    /// When true, every `/mcp` request must carry `Authorization: Bearer <token>`.
    /// Defaults to false: loopback-only access needs no auth out of the box, and
    /// an `Authorization` header (even a stale/wrong one) is ignored.
    #[serde(default)]
    pub require_auth: bool,
}

impl Default for McpConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            port: DEFAULT_MCP_PORT,
            token: String::new(),
            read_only: false,
            require_auth: false,
        }
    }
}

fn default_port() -> u16 {
    DEFAULT_MCP_PORT
}

impl McpConfig {
    /// Generate a token when none is stored; returns whether one was created.
    pub fn ensure_token(&mut self) -> bool {
        if self.token.trim().is_empty() {
            self.token = generate_token();
            true
        } else {
            false
        }
    }

    /// Masked hint for display (never the full secret).
    pub fn token_hint(&self) -> String {
        token_hint(&self.token)
    }
}

/// `<vault>/.znotes/mcp.json`.
pub fn mcp_config_path(vault_root: &Path) -> PathBuf {
    vault_root.join(MCP_CONFIG_DIR).join(MCP_CONFIG_FILE)
}

/// Load the config from disk, generating and persisting a token (and a default
/// disabled file) when the file or token is missing. Corrupt files fall back to
/// defaults instead of blocking vault open.
pub fn load_or_init_config(vault_root: &Path) -> McpConfig {
    let path = mcp_config_path(vault_root);
    let existed = path.exists();
    let mut config = match std::fs::read_to_string(&path) {
        Ok(text) => serde_json::from_str::<McpConfig>(&text).unwrap_or_default(),
        Err(_) => McpConfig::default(),
    };
    if !(MCP_MIN_PORT..=MCP_MAX_PORT).contains(&config.port) {
        config.port = DEFAULT_MCP_PORT;
    }
    let generated = config.ensure_token();
    if generated || !existed {
        let _ = save_config(vault_root, &config);
    }
    config
}

/// Read the config without creating or modifying anything on disk.
///
/// Used by the stdio bridge: it must not create `.znotes/mcp.json` in a vault
/// that the running app has never opened.
pub fn load_config_readonly(vault_root: &Path) -> Option<McpConfig> {
    let path = mcp_config_path(vault_root);
    let text = std::fs::read_to_string(path).ok()?;
    let mut config = serde_json::from_str::<McpConfig>(&text).ok()?;
    if !(MCP_MIN_PORT..=MCP_MAX_PORT).contains(&config.port) {
        config.port = DEFAULT_MCP_PORT;
    }
    Some(config)
}

/// Persist the config atomically under `<vault>/.znotes/mcp.json`.
pub fn save_config(vault_root: &Path, config: &McpConfig) -> Result<(), String> {
    let path = mcp_config_path(vault_root);
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    }
    let bytes = serde_json::to_vec_pretty(config).map_err(|error| error.to_string())?;
    znotes_core::write_atomic(&path, &bytes).map_err(|error| error.to_string())?;
    // Keep the bearer token private to the current user on Unix.
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600));
    }
    Ok(())
}

/// Validate a user-supplied port.
pub fn validate_port(port: u16) -> Result<u16, String> {
    if (MCP_MIN_PORT..=MCP_MAX_PORT).contains(&port) {
        Ok(port)
    } else {
        Err(format!(
            "端口必须在 {MCP_MIN_PORT}–{MCP_MAX_PORT} 之间"
        ))
    }
}

/// Generate a fresh bearer token (`znmcp_` + 48 hex characters).
///
/// Uses the OS CSPRNG through `getrandom`; the fallback (only if the OS source
/// fails) mixes fresh UIDs through BLAKE3 so a token is always produced.
pub fn generate_token() -> String {
    let mut bytes = [0u8; MCP_TOKEN_BYTES];
    if getrandom::getrandom(&mut bytes).is_err() {
        let seed = format!(
            "{}:{}:{}",
            znotes_core::db::new_uid(),
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|duration| duration.as_nanos())
                .unwrap_or(0)
        );
        let hash = blake3::hash(seed.as_bytes());
        bytes.copy_from_slice(&hash.as_bytes()[..MCP_TOKEN_BYTES]);
    }
    let mut token = String::with_capacity(MCP_TOKEN_PREFIX.len() + MCP_TOKEN_BYTES * 2);
    token.push_str(MCP_TOKEN_PREFIX);
    for byte in bytes {
        use std::fmt::Write as _;
        let _ = write!(token, "{byte:02x}");
    }
    token
}

/// Masked token hint: eight bullets plus the last four characters.
pub fn token_hint(token: &str) -> String {
    let trimmed = token.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let chars: Vec<char> = trimmed.chars().collect();
    if chars.len() <= 4 {
        return "••••••••".to_string();
    }
    let tail: String = chars[chars.len() - 4..].iter().collect();
    format!("••••••••{tail}")
}

/// Constant-time byte comparison (length differences are folded into the
/// accumulator so neither content nor length short-circuits the loop).
pub fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    let len = a.len().max(b.len());
    let mut diff = (a.len() ^ b.len()) as u8;
    for index in 0..len {
        let x = *a.get(index).unwrap_or(&0);
        let y = *b.get(index).unwrap_or(&0);
        diff |= x ^ y;
    }
    diff == 0
}

/// Validate an `Authorization` header against the configured bearer token.
pub fn verify_bearer(header_value: Option<&str>, token: &str) -> bool {
    if token.is_empty() {
        return false;
    }
    let Some(value) = header_value else {
        return false;
    };
    let trimmed = value.trim();
    let Some((scheme, rest)) = trimmed.split_once(' ') else {
        return false;
    };
    if !scheme.eq_ignore_ascii_case("bearer") {
        return false;
    }
    constant_time_eq(rest.trim().as_bytes(), token.as_bytes())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_vault(name: &str) -> PathBuf {
        let stamp = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let path = std::env::temp_dir().join(format!(
            "znotes-mcp-config-{name}-{}-{stamp}",
            std::process::id()
        ));
        std::fs::create_dir_all(&path).unwrap();
        path
    }

    #[test]
    fn default_config_is_disabled_on_loopback_default_port() {
        let config = McpConfig::default();
        assert!(!config.enabled);
        assert_eq!(config.port, 3927);
        assert!(!config.read_only);
        assert!(!config.require_auth);
        assert!(config.token.is_empty());
    }

    #[test]
    fn load_or_init_generates_and_persists_a_token_once() {
        let vault = temp_vault("init");
        let path = mcp_config_path(&vault);
        assert!(!path.exists());
        let first = load_or_init_config(&vault);
        assert!(path.exists());
        assert!(first.token.starts_with(MCP_TOKEN_PREFIX));
        assert_eq!(first.token.len(), MCP_TOKEN_PREFIX.len() + MCP_TOKEN_BYTES * 2);
        assert!(!first.enabled, "safe default is opt-in");
        // Reloading keeps the same token and does not rewrite the file.
        let second = load_or_init_config(&vault);
        assert_eq!(first, second);
        let _ = std::fs::remove_dir_all(&vault);
    }

    #[test]
    fn save_and_load_round_trip_and_invalid_port_falls_back() {
        let vault = temp_vault("roundtrip");
        let config = McpConfig {
            enabled: true,
            port: 4123,
            token: "znmcp_custom".into(),
            read_only: true,
            require_auth: true,
        };
        save_config(&vault, &config).unwrap();
        let saved = std::fs::read_to_string(mcp_config_path(&vault)).unwrap();
        assert!(saved.contains("\"require_auth\": true"), "{saved}");
        assert_eq!(load_or_init_config(&vault), config);
        assert_eq!(load_config_readonly(&vault), Some(config));

        // A stored port outside the allowed range is normalised to the default.
        let broken = McpConfig {
            port: 80,
            ..McpConfig::default()
        };
        save_config(&vault, &broken).unwrap();
        let loaded = load_or_init_config(&vault);
        assert_eq!(loaded.port, DEFAULT_MCP_PORT);
        assert!(!loaded.token.is_empty());
        let _ = std::fs::remove_dir_all(&vault);
    }

    #[test]
    fn legacy_config_without_require_auth_loads_as_no_auth() {
        let vault = temp_vault("legacy");
        let path = mcp_config_path(&vault);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        // Old mcp.json written before the require_auth field existed.
        let legacy = r#"{
  "enabled": true,
  "port": 4123,
  "token": "znmcp_legacy_token",
  "read_only": false
}"#;
        std::fs::write(&path, legacy).unwrap();
        let loaded = load_or_init_config(&vault);
        assert_eq!(loaded.token, "znmcp_legacy_token");
        assert_eq!(loaded.port, 4123);
        assert!(loaded.enabled);
        assert!(!loaded.require_auth, "missing field defaults to no auth");
        let readonly = load_config_readonly(&vault).unwrap();
        assert!(!readonly.require_auth);
        assert_eq!(readonly.token, "znmcp_legacy_token");
        // Saving writes the new field without dropping the existing token.
        let mut updated = loaded.clone();
        updated.require_auth = true;
        save_config(&vault, &updated).unwrap();
        let reloaded = load_or_init_config(&vault);
        assert!(reloaded.require_auth);
        assert_eq!(reloaded.token, "znmcp_legacy_token");
        let _ = std::fs::remove_dir_all(&vault);
    }

    #[test]
    fn config_path_is_device_local_under_znotes() {
        let vault = Path::new("D:/Notes");
        let path = mcp_config_path(vault);
        assert!(path.ends_with(".znotes/mcp.json") || path.ends_with(".znotes\\mcp.json"));
    }

    #[test]
    fn validate_port_accepts_only_unprivileged_ports() {
        assert_eq!(validate_port(1024).unwrap(), 1024);
        assert_eq!(validate_port(65535).unwrap(), 65535);
        assert!(validate_port(0).is_err());
        assert!(validate_port(80).is_err());
        assert!(validate_port(1023).is_err());
    }

    #[test]
    fn token_hint_masks_everything_but_the_tail() {
        assert_eq!(token_hint(""), "");
        assert_eq!(token_hint("abcd"), "••••••••");
        let token = "znmcp_0123456789abcdef";
        let hint = token_hint(token);
        assert!(hint.ends_with("cdef"));
        assert!(!hint.contains("0123456789"));
        assert_eq!(hint, "••••••••cdef");
    }

    #[test]
    fn bearer_verification_requires_exact_token_in_constant_time() {
        let token = generate_token();
        assert!(verify_bearer(Some(&format!("Bearer {token}")), &token));
        assert!(verify_bearer(Some(&format!("bearer   {token}  ")), &token));
        assert!(!verify_bearer(Some("Bearer wrong"), &token));
        assert!(!verify_bearer(Some(&format!("Basic {token}")), &token));
        assert!(!verify_bearer(None, &token));
        assert!(!verify_bearer(Some("Bearer "), &token));
        assert!(!verify_bearer(Some("Bearer anything"), ""));
        assert!(constant_time_eq(b"abc", b"abc"));
        assert!(!constant_time_eq(b"abc", b"abd"));
        assert!(!constant_time_eq(b"abc", b"ab"));
        assert!(constant_time_eq(b"", b""));
    }

    #[test]
    fn generated_tokens_are_unique_and_random() {
        let first = generate_token();
        let second = generate_token();
        assert_ne!(first, second);
        assert!(first.starts_with(MCP_TOKEN_PREFIX));
        assert!(first[MCP_TOKEN_PREFIX.len()..]
            .chars()
            .all(|ch| ch.is_ascii_hexdigit() && !ch.is_ascii_uppercase()));
    }
}
