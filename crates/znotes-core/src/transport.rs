//! Pure helpers shared by the client sync transport (N83).
//!
//! This module holds the parts of the wire transport that are **pure**: parsing
//! a `ws://` / `wss://` server URL into a host/port/scheme (including bracketed
//! IPv6 literals such as `ws://[::1]:8080`), building the per-document
//! `…/sync?doc=…&token=…` URL, and the single rule that decides which
//! [`SyncEvent`] a connection attempt produces.
//!
//! The actual socket (tokio-tungstenite) lives in the desktop crate, which is
//! the only layer allowed to pull an async runtime. Keeping the URL parsing and
//! the attempt→event mapping here means they can be unit-tested without a
//! network, and the desktop supervisor cannot drift from the rule the tests
//! pin down.
//!
//! # Why the mapping lives here
//!
//! The original supervisor resolved "is the server reachable?" with a plain TCP
//! connect and then always emitted [`SyncEvent::Connected`]. Because `Connected`
//! resets [`SyncState::consecutive_failures`](crate::sync_state::SyncState) to
//! zero, a transport that kept failing right after the probe could never grow
//! its backoff — every cycle went `… → Connected (reset) → flush fails → Error`.
//! The fix is that a *failed* connection attempt must map to
//! [`SyncEvent::ConnectionLost`], never to `Connected`; this function is that
//! rule in one place.

use std::fmt;
use std::net::Ipv6Addr;

use crate::sync_state::SyncEvent;

/// Default port for a plain `ws://` URL.
pub const DEFAULT_WS_PORT: u16 = 80;
/// Default port for a `wss://` URL.
pub const DEFAULT_WSS_PORT: u16 = 443;
/// Path the sync server exposes its WebSocket upgrade on.
pub const SYNC_PATH: &str = "/sync";

/// The transport scheme of a server URL.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Scheme {
    /// Plain WebSocket (`ws://`).
    Ws,
    /// WebSocket over TLS (`wss://`).
    Wss,
}

impl Scheme {
    /// The scheme spelling without the `://` suffix (`"ws"` / `"wss"`).
    pub const fn as_str(self) -> &'static str {
        match self {
            Scheme::Ws => "ws",
            Scheme::Wss => "wss",
        }
    }

    /// The port used when the URL does not spell one out.
    pub const fn default_port(self) -> u16 {
        match self {
            Scheme::Ws => DEFAULT_WS_PORT,
            Scheme::Wss => DEFAULT_WSS_PORT,
        }
    }
}

/// A parsed sync server endpoint.
///
/// `host` never carries the IPv6 brackets; [`ServerEndpoint::authority`]
/// re-adds them when building a URL so a literal like `::1` round-trips.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ServerEndpoint {
    /// `ws` or `wss`.
    pub scheme: Scheme,
    /// Host name, IPv4 address or bare IPv6 literal (no brackets).
    pub host: String,
    /// TCP port to connect to.
    pub port: u16,
}

impl ServerEndpoint {
    /// `host:port`, with the host bracketed when it is an IPv6 literal.
    pub fn authority(&self) -> String {
        if self.host.contains(':') {
            format!("[{}]:{}", self.host, self.port)
        } else {
            format!("{}:{}", self.host, self.port)
        }
    }

    /// The WebSocket URL for one document, carrying `doc` and `token` as query
    /// parameters (the server accepts either query or header auth).
    ///
    /// Account tokens (`za1.…`) require `doc`; share tokens embed it, but
    /// sending it as well is harmless because the server only checks that the
    /// two agree.
    pub fn sync_url(&self, doc_id: &str, token: &str) -> String {
        format!(
            "{}://{}{}?doc={}&token={}",
            self.scheme.as_str(),
            self.authority(),
            SYNC_PATH,
            doc_id,
            token
        )
    }
}

/// Why a server URL could not be parsed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum UrlError {
    /// The URL did not start with `ws://` or `wss://`.
    NotWebSocket,
    /// No host component was present.
    MissingHost,
    /// The port was present but not a `u16`.
    BadPort,
    /// A bracketed (or colon-rich) host was not a valid IPv6 literal.
    BadIpv6,
}

impl fmt::Display for UrlError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            UrlError::NotWebSocket => f.write_str("sync server URL must start with ws:// or wss://"),
            UrlError::MissingHost => f.write_str("sync server URL is missing a host"),
            UrlError::BadPort => f.write_str("sync server port is not a valid number"),
            UrlError::BadIpv6 => f.write_str("sync server host is not a valid IPv6 address"),
        }
    }
}

impl std::error::Error for UrlError {}

/// Parse a `ws://` / `wss://` URL into a [`ServerEndpoint`].
///
/// Handles:
/// * default ports (`ws` → 80, `wss` → 443);
/// * an explicit `:port`;
/// * bracketed IPv6 literals (`ws://[::1]:8080`, `wss://[2001:db8::1]`);
/// * a bare, unbracketed IPv6 literal with no port (`wss://::1`).
///
/// The path and query are ignored for connection purposes: the client always
/// speaks to the fixed [`SYNC_PATH`] and appends its own `doc`/`token`.
pub fn parse_server_url(raw: &str) -> Result<ServerEndpoint, UrlError> {
    let trimmed = raw.trim();
    let (scheme, rest) = if let Some(rest) = trimmed.strip_prefix("ws://") {
        (Scheme::Ws, rest)
    } else if let Some(rest) = trimmed.strip_prefix("wss://") {
        (Scheme::Wss, rest)
    } else {
        return Err(UrlError::NotWebSocket);
    };

    let authority = rest
        .split(['/', '?', '#'])
        .next()
        .unwrap_or_default()
        .trim();
    if authority.is_empty() {
        return Err(UrlError::MissingHost);
    }

    let (host, port) = if let Some(after) = authority.strip_prefix('[') {
        // Bracketed IPv6 literal: `[host]` or `[host]:port`.
        let (host, tail) = after.split_once(']').ok_or(UrlError::BadIpv6)?;
        if host.parse::<Ipv6Addr>().is_err() {
            return Err(UrlError::BadIpv6);
        }
        let port = match tail {
            "" => scheme.default_port(),
            _ => {
                let port = tail.strip_prefix(':').ok_or(UrlError::BadIpv6)?;
                parse_port(port)?
            }
        };
        (host.to_string(), port)
    } else if authority.matches(':').count() > 1 {
        // More than one colon and no brackets: this can only be a bare IPv6
        // literal (an unbracketed `host:port` has exactly one colon).
        if authority.parse::<Ipv6Addr>().is_ok() {
            (authority.to_string(), scheme.default_port())
        } else {
            return Err(UrlError::BadIpv6);
        }
    } else if let Some((host, port)) = authority.rsplit_once(':') {
        if host.is_empty() {
            return Err(UrlError::MissingHost);
        }
        (host.to_string(), parse_port(port)?)
    } else {
        (authority.to_string(), scheme.default_port())
    };

    if host.is_empty() {
        return Err(UrlError::MissingHost);
    }

    Ok(ServerEndpoint {
        scheme,
        host,
        port,
    })
}

fn parse_port(raw: &str) -> Result<u16, UrlError> {
    if raw.is_empty() {
        return Err(UrlError::BadPort);
    }
    raw.parse::<u16>().map_err(|_| UrlError::BadPort)
}

/// Map the outcome of one connection attempt onto the event the supervisor
/// feeds the state machine.
///
/// A success becomes [`SyncEvent::Connected`] (which resets the failure
/// counter); **any** failure becomes [`SyncEvent::ConnectionLost`], which
/// increments the failure counter and schedules a longer backoff. Crucially a
/// failed attempt never yields `Connected`, so repeated failures keep growing
/// the delay instead of resetting it to one second.
pub fn connection_attempt_event(result: &Result<(), String>) -> SyncEvent {
    match result {
        Ok(()) => SyncEvent::Connected,
        Err(message) => SyncEvent::ConnectionLost {
            message: Some(message.clone()),
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_default_ports_and_paths() {
        let ws = parse_server_url("ws://localhost/sync?doc=x").unwrap();
        assert_eq!(
            ws,
            ServerEndpoint {
                scheme: Scheme::Ws,
                host: "localhost".into(),
                port: 80
            }
        );
        let wss = parse_server_url("wss://sync.example.com").unwrap();
        assert_eq!(wss.scheme, Scheme::Wss);
        assert_eq!(wss.port, 443);
    }

    #[test]
    fn parses_bracketed_ipv6_with_and_without_port() {
        let with_port = parse_server_url("ws://[::1]:8080/sync").unwrap();
        assert_eq!(with_port.host, "::1");
        assert_eq!(with_port.port, 8080);
        assert_eq!(with_port.authority(), "[::1]:8080");

        let no_port = parse_server_url("wss://[2001:db8::1]").unwrap();
        assert_eq!(no_port.host, "2001:db8::1");
        assert_eq!(no_port.port, 443);
        assert_eq!(no_port.authority(), "[2001:db8::1]:443");
    }

    #[test]
    fn parses_bare_ipv6_literal() {
        let bare = parse_server_url("wss://::1").unwrap();
        assert_eq!(bare.host, "::1");
        assert_eq!(bare.port, 443);
    }

    #[test]
    fn rejects_bad_urls() {
        assert_eq!(parse_server_url("http://x"), Err(UrlError::NotWebSocket));
        assert_eq!(parse_server_url("ws://"), Err(UrlError::MissingHost));
        assert_eq!(parse_server_url("ws://host:notaport"), Err(UrlError::BadPort));
        assert_eq!(parse_server_url("ws://[::1"), Err(UrlError::BadIpv6));
        assert_eq!(parse_server_url("ws://[zzz]"), Err(UrlError::BadIpv6));
    }

    #[test]
    fn builds_sync_url_for_account_and_share_tokens() {
        let endpoint = parse_server_url("ws://127.0.0.1:8080").unwrap();
        assert_eq!(
            endpoint.sync_url("note-1", "za1.aa.bb"),
            "ws://127.0.0.1:8080/sync?doc=note-1&token=za1.aa.bb"
        );
        let v6 = parse_server_url("ws://[::1]:9000").unwrap();
        assert_eq!(
            v6.sync_url("note-2", "zs1.cc.dd"),
            "ws://[::1]:9000/sync?doc=note-2&token=zs1.cc.dd"
        );
    }

    #[test]
    fn attempt_outcome_maps_failure_to_connection_lost() {
        assert_eq!(connection_attempt_event(&Ok(())), SyncEvent::Connected);
        assert_eq!(
            connection_attempt_event(&Err("boom".into())),
            SyncEvent::ConnectionLost {
                message: Some("boom".into())
            }
        );
    }
}
