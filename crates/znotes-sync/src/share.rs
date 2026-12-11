//! Share-link model: token format, permission, expiry and anonymous URLs.
//!
//! A share is a bearer credential for exactly one document. The server mints
//! the token, stores only its SHA-256 hash, and re-checks the stored row on
//! every access, so the rules below are the *client-visible* rules the server
//! enforces (see `apps/server/src/share.rs`):
//!
//! * two permissions — [`SharePermission::Read`] and
//!   [`SharePermission::Write`];
//! * an optional expiry; at or after `expires_at` the link is dead;
//! * revocation is immediate and outranks every other check;
//! * a token names one `doc_id` and grants nothing else.
//!
//! # Token format
//!
//! ```text
//! zs1.<32 hex share id>.<64 hex secret>
//! ```
//!
//! The public id lets the server fetch exactly one candidate row; the secret is
//! the part that must never leak. [`ShareToken`]'s `Debug` output redacts it and
//! [`ShareToken::redacted`] produces a display form safe for a UI or a log.
//!
//! # Links
//!
//! The server exposes two anonymous transports for a share:
//!
//! * `GET {base}/api/shared/doc?token=…` — HTTP snapshot (binary CRDT update,
//!   document id and permission in response headers);
//! * `GET {base}/sync?token=…&doc=…` — WebSocket sync, read or read/write
//!   depending on the share permission.
//!
//! [`http_share_url`] and [`sync_share_url`] build these URLs from a server
//! address (`http`, `https`, `ws` or `wss` are accepted and normalised), and
//! [`parse_share_link`] turns a pasted link back into its base address, token
//! and optional document id. Parsing performs format checks only; whether the
//! link is live is always the server's decision.
//!
//! This module is pure logic: no network, no async runtime, no filesystem.

use std::fmt;

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use thiserror::Error;

/// Token prefix. Bumped if the wire format ever changes.
pub const TOKEN_PREFIX: &str = "zs1";
/// Hex characters in the public share id (16 random bytes).
pub const SHARE_ID_HEX_LEN: usize = 32;
/// Hex characters in the secret (32 random bytes).
pub const SECRET_HEX_LEN: usize = 64;
/// Upper bound for a share TTL: ten years, in seconds.
pub const MAX_TTL_SECS: u64 = 315_360_000;
/// Maximum document id length, matching the server's `valid_doc_id`.
pub const DOC_ID_MAX_LEN: usize = 128;
/// HTTP endpoint that serves an anonymous snapshot for a share token.
pub const SHARE_HTTP_PATH: &str = "/api/shared/doc";
/// WebSocket endpoint that syncs a shared document for a share token.
pub const SHARE_SYNC_PATH: &str = "/sync";
/// Query parameter carrying the share token.
pub const SHARE_TOKEN_PARAM: &str = "token";
/// Query parameter naming the document for a sync link.
pub const SHARE_DOC_PARAM: &str = "doc";

/// What a share token may do.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SharePermission {
    /// Subscribe and read, but never write.
    Read,
    /// Read and write.
    Write,
}

impl SharePermission {
    /// Canonical wire/storage name.
    pub fn as_str(self) -> &'static str {
        match self {
            SharePermission::Read => "read",
            SharePermission::Write => "write",
        }
    }

    /// Parse the closed set of permission names.
    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "read" => Some(SharePermission::Read),
            "write" => Some(SharePermission::Write),
            _ => None,
        }
    }

    /// Whether updates may be written through this permission.
    pub fn can_write(self) -> bool {
        matches!(self, SharePermission::Write)
    }
}

/// Why a token, link or TTL was rejected.
#[derive(Debug, Error, PartialEq, Eq)]
pub enum ShareError {
    /// The OS CSPRNG refused to produce randomness.
    #[error("cryptographic randomness unavailable: {0}")]
    Random(String),
    /// `expires_in_secs` was zero or above [`MAX_TTL_SECS`].
    #[error("expires_in_secs must be between 1 and {MAX_TTL_SECS}")]
    InvalidTtl,
    /// A token string did not match `zs1.<id>.<secret>`.
    #[error("invalid share token")]
    InvalidToken,
    /// A link could not be interpreted as a share link.
    #[error("invalid share link: {0}")]
    InvalidLink(&'static str),
}

/// `zs1.<share id>.<secret>`; `Debug` redacts the secret.
#[derive(Clone, PartialEq, Eq)]
pub struct ShareToken {
    share_id: String,
    secret: String,
}

impl fmt::Debug for ShareToken {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ShareToken")
            .field("share_id", &self.share_id)
            .field("secret", &"<redacted>")
            .finish()
    }
}

impl ShareToken {
    /// Mint a token from the OS CSPRNG.
    pub fn generate() -> Result<Self, ShareError> {
        let mut id = [0u8; SHARE_ID_HEX_LEN / 2];
        let mut secret = [0u8; SECRET_HEX_LEN / 2];
        getrandom::fill(&mut id).map_err(|e| ShareError::Random(e.to_string()))?;
        getrandom::fill(&mut secret).map_err(|e| ShareError::Random(e.to_string()))?;
        Ok(Self {
            share_id: hex_encode(&id),
            secret: hex_encode(&secret),
        })
    }

    /// Parse a presented token. Hex digits are accepted in either case and
    /// normalised to lowercase, exactly as the server does. Anything outside
    /// the fixed format is [`ShareError::InvalidToken`].
    pub fn parse(raw: &str) -> Result<Self, ShareError> {
        let rest = raw
            .strip_prefix(TOKEN_PREFIX)
            .and_then(|rest| rest.strip_prefix('.'))
            .ok_or(ShareError::InvalidToken)?;
        let (share_id, secret) = rest.split_once('.').ok_or(ShareError::InvalidToken)?;
        if share_id.len() != SHARE_ID_HEX_LEN
            || secret.len() != SECRET_HEX_LEN
            || !share_id.bytes().all(|b| b.is_ascii_hexdigit())
            || !secret.bytes().all(|b| b.is_ascii_hexdigit())
        {
            return Err(ShareError::InvalidToken);
        }
        Ok(Self {
            share_id: share_id.to_ascii_lowercase(),
            secret: secret.to_ascii_lowercase(),
        })
    }

    /// Whether a raw string is a well-formed token.
    pub fn is_well_formed(raw: &str) -> bool {
        Self::parse(raw).is_ok()
    }

    /// The public share id (the only part the server persists in the clear).
    pub fn public_id(&self) -> &str {
        &self.share_id
    }

    /// The full bearer token. Only for handing to the one user who asked for it.
    pub fn expose(&self) -> String {
        format!("{TOKEN_PREFIX}.{}.{}", self.share_id, self.secret)
    }

    /// SHA-256 of the full token, lowercase hex — the value the server stores.
    pub fn hash_hex(&self) -> String {
        hash_token_hex(self)
    }

    /// Display form that reveals the id but never the secret:
    /// `zs1.<id>.••••••`.
    pub fn redacted(&self) -> String {
        format!("{TOKEN_PREFIX}.{}.{}", self.share_id, "•".repeat(6))
    }
}

/// SHA-256 of a token's full wire form, lowercase hex encoded.
pub fn hash_token_hex(token: &ShareToken) -> String {
    hex_encode(&Sha256::digest(token.expose().as_bytes()))
}

/// Constant-time comparison of a stored hash against a presented token.
///
/// The server compares inside a single `sha2` digest; this helper mirrors it
/// for clients that cache a token and re-check a stored hash. Length alone is
/// leaked, which is fixed by the format.
pub fn hash_matches(stored_hex: &str, token: &ShareToken) -> bool {
    let expected = stored_hex.as_bytes();
    let computed = token.hash_hex();
    let computed = computed.as_bytes();
    if expected.len() != computed.len() {
        return false;
    }
    let mut difference = 0u8;
    for (stored, candidate) in expected.iter().zip(computed) {
        difference |= stored ^ candidate;
    }
    difference == 0
}

/// Resolve a TTL into an absolute expiry.
///
/// `None` means "never expires". `Some(0)` and values above [`MAX_TTL_SECS`]
/// are rejected; a huge `now` saturates instead of overflowing.
pub fn expiry_from_ttl(now: i64, expires_in_secs: Option<u64>) -> Result<Option<i64>, ShareError> {
    match expires_in_secs {
        None => Ok(None),
        Some(secs) if secs == 0 || secs > MAX_TTL_SECS => Err(ShareError::InvalidTtl),
        Some(secs) => Ok(Some(
            now.saturating_add(i64::try_from(secs).unwrap_or(i64::MAX)),
        )),
    }
}

/// Lifecycle state of a share row at one instant.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ShareStatus {
    /// Usable, with this permission (carried by the caller's row).
    Active,
    /// `now >= expires_at`.
    Expired,
    /// Explicitly revoked.
    Revoked,
}

/// Judge a share row at `now`. Revocation outranks expiry, and expiry is
/// inclusive: a share is dead at the exact second it expires.
pub fn share_status(revoked: bool, expires_at: Option<i64>, now: i64) -> ShareStatus {
    if revoked {
        ShareStatus::Revoked
    } else if expires_at.is_some_and(|at| now >= at) {
        ShareStatus::Expired
    } else {
        ShareStatus::Active
    }
}

/// Permission granted by a row at `now`, or `None` when it grants nothing.
pub fn granted_permission(
    permission: SharePermission,
    revoked: bool,
    expires_at: Option<i64>,
    now: i64,
) -> Option<SharePermission> {
    match share_status(revoked, expires_at, now) {
        ShareStatus::Active => Some(permission),
        ShareStatus::Expired | ShareStatus::Revoked => None,
    }
}

/// Seconds until expiry, or `None` for a never-expiring share. Never negative:
/// an elapsed expiry reports `0`.
pub fn remaining_secs(expires_at: Option<i64>, now: i64) -> Option<i64> {
    expires_at.map(|at| at.saturating_sub(now).max(0))
}

/// Whether a document id is acceptable (matches the server's `valid_doc_id`).
pub fn is_valid_doc_id(doc_id: &str) -> bool {
    !doc_id.is_empty()
        && doc_id.len() <= DOC_ID_MAX_LEN
        && doc_id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b':'))
}

/// Which anonymous transport a link uses.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ShareTransport {
    /// `GET /api/shared/doc` snapshot.
    Http,
    /// `GET /sync` WebSocket.
    Sync,
}

/// A share link split into the parts a client needs.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedShareLink {
    /// Server address (with any reverse-proxy prefix), no trailing slash.
    pub base_url: String,
    pub token: ShareToken,
    pub transport: ShareTransport,
    /// Document named by a sync link (`doc=`); absent for HTTP links.
    pub doc_id: Option<String>,
}

/// Normalise a server address for `transport`, rejecting anything that is not
/// an `http`, `https`, `ws` or `wss` base without a query or fragment.
pub fn normalize_base(base_url: &str, transport: ShareTransport) -> Result<String, ShareError> {
    let trimmed = base_url.trim().trim_end_matches('/');
    let (scheme, rest) = trimmed
        .split_once("://")
        .ok_or(ShareError::InvalidLink("server address has no scheme"))?;
    if rest.is_empty() || rest.contains('?') || rest.contains('#') {
        return Err(ShareError::InvalidLink("server address is incomplete"));
    }
    let mapped = match (transport, scheme.to_ascii_lowercase().as_str()) {
        (ShareTransport::Http, "http") => "http",
        (ShareTransport::Http, "https") => "https",
        (ShareTransport::Http, "ws") => "http",
        (ShareTransport::Http, "wss") => "https",
        (ShareTransport::Sync, "http") => "ws",
        (ShareTransport::Sync, "https") => "wss",
        (ShareTransport::Sync, "ws") => "ws",
        (ShareTransport::Sync, "wss") => "wss",
        _ => {
            return Err(ShareError::InvalidLink(
                "server address scheme is not supported",
            ))
        }
    };
    Ok(format!("{mapped}://{rest}"))
}

/// Build `{base}/api/shared/doc?token=…` from a server address.
pub fn http_share_url(base_url: &str, token: &ShareToken) -> Result<String, ShareError> {
    let base = normalize_base(base_url, ShareTransport::Http)?;
    Ok(format!(
        "{base}{SHARE_HTTP_PATH}?{SHARE_TOKEN_PARAM}={}",
        token.expose()
    ))
}

/// Build `{base}/sync?token=…[&doc=…]` from a server address.
pub fn sync_share_url(
    base_url: &str,
    token: &ShareToken,
    doc_id: Option<&str>,
) -> Result<String, ShareError> {
    let base = normalize_base(base_url, ShareTransport::Sync)?;
    let mut url = format!(
        "{base}{SHARE_SYNC_PATH}?{SHARE_TOKEN_PARAM}={}",
        token.expose()
    );
    if let Some(doc_id) = doc_id {
        if !is_valid_doc_id(doc_id) {
            return Err(ShareError::InvalidLink("document id is not acceptable"));
        }
        url.push('&');
        url.push_str(SHARE_DOC_PARAM);
        url.push('=');
        url.push_str(&percent_encode(doc_id));
    }
    Ok(url)
}

/// Parse a pasted share link (HTTP snapshot or sync WebSocket).
///
/// The token is format-checked, the endpoint path is verified and the address
/// is returned with any reverse-proxy prefix intact. Liveness is not judged
/// here.
pub fn parse_share_link(raw: &str) -> Result<ParsedShareLink, ShareError> {
    let raw = raw.trim();
    if raw.is_empty() {
        return Err(ShareError::InvalidLink("link is empty"));
    }
    let without_fragment = raw.split('#').next().unwrap_or("");
    let (scheme, rest) = without_fragment
        .split_once("://")
        .ok_or(ShareError::InvalidLink("link has no scheme"))?;
    let transport = match scheme.to_ascii_lowercase().as_str() {
        "http" | "https" => ShareTransport::Http,
        "ws" | "wss" => ShareTransport::Sync,
        _ => return Err(ShareError::InvalidLink("link scheme is not supported")),
    };
    let (before_query, query) = rest
        .split_once('?')
        .ok_or(ShareError::InvalidLink("link has no query string"))?;
    let (authority, path) = match before_query.find('/') {
        Some(index) => (&before_query[..index], &before_query[index..]),
        None => (before_query, ""),
    };
    if authority.is_empty() {
        return Err(ShareError::InvalidLink("link has no host"));
    }
    let endpoint = match transport {
        ShareTransport::Http => SHARE_HTTP_PATH,
        ShareTransport::Sync => SHARE_SYNC_PATH,
    };
    let prefix =
        path.trim_end_matches('/')
            .strip_suffix(endpoint)
            .ok_or(ShareError::InvalidLink(
                "link does not point at a shared document endpoint",
            ))?;
    let raw_token = query_param(query, SHARE_TOKEN_PARAM)
        .ok_or(ShareError::InvalidLink("link has no share token"))?;
    let token = ShareToken::parse(&raw_token)?;
    let doc_id = match transport {
        ShareTransport::Http => None,
        ShareTransport::Sync => query_param(query, SHARE_DOC_PARAM).filter(|doc| !doc.is_empty()),
    };
    if let Some(doc_id) = &doc_id {
        if !is_valid_doc_id(doc_id) {
            return Err(ShareError::InvalidLink("document id is not acceptable"));
        }
    }
    let prefix = prefix.trim_end_matches('/');
    Ok(ParsedShareLink {
        base_url: format!("{}://{authority}{prefix}", scheme.to_ascii_lowercase()),
        token,
        transport,
        doc_id,
    })
}

/* --------------------------------------------------------------------------
 * Small encoding helpers (no extra dependencies)
 * ---------------------------------------------------------------------- */

fn hex_encode(bytes: &[u8]) -> String {
    const DIGITS: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        out.push(DIGITS[(byte >> 4) as usize] as char);
        out.push(DIGITS[(byte & 0x0f) as usize] as char);
    }
    out
}

fn percent_encode(value: &str) -> String {
    const HEX: &[u8; 16] = b"0123456789ABCDEF";
    let mut out = String::with_capacity(value.len());
    for byte in value.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b':' | b'~') {
            out.push(byte as char);
        } else {
            out.push('%');
            out.push(HEX[(byte >> 4) as usize] as char);
            out.push(HEX[(byte & 0x0f) as usize] as char);
        }
    }
    out
}

fn percent_decode(value: &str) -> String {
    let bytes = value.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        match bytes[index] {
            b'%' if index + 2 < bytes.len() => {
                let high = (bytes[index + 1] as char).to_digit(16);
                let low = (bytes[index + 2] as char).to_digit(16);
                if let (Some(high), Some(low)) = (high, low) {
                    out.push((high * 16 + low) as u8);
                    index += 3;
                    continue;
                }
                out.push(b'%');
                index += 1;
            }
            b'+' => {
                out.push(b' ');
                index += 1;
            }
            byte => {
                out.push(byte);
                index += 1;
            }
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn query_param(query: &str, key: &str) -> Option<String> {
    for pair in query.split('&') {
        let (raw_key, raw_value) = pair.split_once('=').unwrap_or((pair, ""));
        if percent_decode(raw_key) == key {
            return Some(percent_decode(raw_value));
        }
    }
    None
}
