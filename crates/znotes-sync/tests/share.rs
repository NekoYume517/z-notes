//! Contract tests for the share-link model (N38).
//!
//! These pin the rules the server enforces, so a client can tell a malformed
//! link from a merely expired one before it ever makes a request.

#![cfg(feature = "share")]

use znotes_sync::share::{
    expiry_from_ttl, granted_permission, hash_matches, hash_token_hex, http_share_url,
    is_valid_doc_id, normalize_base, parse_share_link, remaining_secs, share_status,
    sync_share_url, ShareError, SharePermission, ShareStatus, ShareToken, ShareTransport,
    DOC_ID_MAX_LEN, MAX_TTL_SECS, SECRET_HEX_LEN, SHARE_HTTP_PATH, SHARE_ID_HEX_LEN,
    SHARE_SYNC_PATH, TOKEN_PREFIX,
};

fn mint_token() -> ShareToken {
    ShareToken::generate().unwrap()
}

#[test]
fn token_wire_format_is_zs1_id_secret() {
    let token = mint_token();
    let raw = token.expose();
    let parts: Vec<&str> = raw.split('.').collect();
    assert_eq!(parts.len(), 3);
    assert_eq!(parts[0], TOKEN_PREFIX);
    assert_eq!(parts[1].len(), SHARE_ID_HEX_LEN);
    assert_eq!(parts[2].len(), SECRET_HEX_LEN);
    assert!(parts[1].bytes().all(|b| b.is_ascii_hexdigit()));
    assert!(parts[2].bytes().all(|b| b.is_ascii_hexdigit()));

    let parsed = ShareToken::parse(&raw).unwrap();
    assert_eq!(parsed, token);
    assert_eq!(parsed.public_id(), token.public_id());
}

#[test]
fn tokens_are_random_and_distinct() {
    let first = mint_token();
    let second = mint_token();
    assert_ne!(first.public_id(), second.public_id());
    assert_ne!(first.expose(), second.expose());
}

#[test]
fn parsing_normalises_uppercase_hex() {
    let token = mint_token();
    let raw = format!(
        "{TOKEN_PREFIX}.{}.{}",
        token.public_id().to_ascii_uppercase(),
        token
            .expose()
            .rsplit('.')
            .next()
            .unwrap()
            .to_ascii_uppercase()
    );
    let normalized = ShareToken::parse(&raw).unwrap();
    assert_eq!(normalized, token);
    assert!(normalized
        .expose()
        .bytes()
        .all(|b| b.is_ascii_lowercase() || b == b'.' || b.is_ascii_digit()));
    assert_eq!(ShareToken::parse(&normalized.expose()).unwrap(), normalized);
}

#[test]
fn malformed_tokens_are_rejected() {
    let good = mint_token().expose();
    let secret = good.rsplit('.').next().unwrap();
    let id = good.split('.').nth(1).unwrap();
    let cases = [
        String::new(),
        "zs1".to_string(),
        "zs1.".to_string(),
        "zs1.abc.def".to_string(),
        format!("zs2.{id}.{secret}"),
        format!("zs1.{}.{secret}", "0".repeat(SHARE_ID_HEX_LEN - 1)),
        format!("zs1.{id}.{}", "0".repeat(SECRET_HEX_LEN - 1)),
        format!("zs1.{id}.{secret}.extra"),
        format!("zs1.{}.{secret}", "g".repeat(SHARE_ID_HEX_LEN)),
        format!("zs1.{id}.{}", "Z".repeat(SECRET_HEX_LEN)),
        format!(" {good}"),
    ];
    for raw in cases {
        assert!(
            ShareToken::parse(&raw).is_err(),
            "should reject token {raw:?}"
        );
        assert!(!ShareToken::is_well_formed(&raw), "{raw:?}");
    }
}

#[test]
fn debug_and_redacted_never_expose_the_secret() {
    let token = mint_token();
    let secret = token.expose().rsplit('.').next().unwrap().to_string();
    let debug = format!("{token:?}");
    assert!(!debug.contains(secret.as_str()));
    assert!(debug.contains("<redacted>"));

    let redacted = token.redacted();
    assert!(redacted.starts_with(&format!("{TOKEN_PREFIX}.{}", token.public_id())));
    assert!(!redacted.contains(secret.as_str()));
}

#[test]
fn hash_is_sha256_hex_and_matches_only_the_same_token() {
    let token = mint_token();
    let hash = hash_token_hex(&token);
    assert_eq!(hash.len(), 64);
    assert!(hash.bytes().all(|b| b.is_ascii_hexdigit()));
    assert_eq!(hash, token.hash_hex());
    assert_eq!(
        hash,
        hash_token_hex(&ShareToken::parse(&token.expose()).unwrap())
    );

    assert!(hash_matches(&hash, &token));
    assert!(!hash_matches(&hash, &mint_token()));
    assert!(!hash_matches("", &token));
    assert!(!hash_matches(&hash[..63], &token));
    // Uppercase hashes are not the canonical stored form.
    assert!(!hash_matches(&hash.to_ascii_uppercase(), &token));
}

#[test]
fn permissions_use_the_closed_lowercase_set() {
    assert_eq!(SharePermission::Read.as_str(), "read");
    assert_eq!(SharePermission::Write.as_str(), "write");
    assert_eq!(SharePermission::parse("read"), Some(SharePermission::Read));
    assert_eq!(
        SharePermission::parse("write"),
        Some(SharePermission::Write)
    );
    for bogus in ["Read", "WRITE", "admin", "", "readonly"] {
        assert_eq!(SharePermission::parse(bogus), None, "{bogus:?}");
    }
    assert!(!SharePermission::Read.can_write());
    assert!(SharePermission::Write.can_write());
}

#[test]
fn ttl_is_bounded_and_saturates() {
    assert_eq!(expiry_from_ttl(1_000, None).unwrap(), None);
    assert_eq!(expiry_from_ttl(1_000, Some(1)).unwrap(), Some(1_001));
    assert_eq!(
        expiry_from_ttl(1_000, Some(MAX_TTL_SECS)).unwrap(),
        Some(1_000 + MAX_TTL_SECS as i64)
    );
    assert_eq!(expiry_from_ttl(1_000, Some(0)), Err(ShareError::InvalidTtl));
    assert_eq!(
        expiry_from_ttl(1_000, Some(MAX_TTL_SECS + 1)),
        Err(ShareError::InvalidTtl)
    );
    assert_eq!(expiry_from_ttl(i64::MAX, Some(60)).unwrap(), Some(i64::MAX));
}

#[test]
fn revocation_outranks_expiry_and_expiry_is_inclusive() {
    assert_eq!(share_status(false, None, 0), ShareStatus::Active);
    assert_eq!(share_status(true, None, 0), ShareStatus::Revoked);
    assert_eq!(share_status(true, Some(5), 9), ShareStatus::Revoked);
    assert_eq!(share_status(false, Some(5), 4), ShareStatus::Active);
    assert_eq!(share_status(false, Some(5), 5), ShareStatus::Expired);
    assert_eq!(share_status(false, Some(5), 6), ShareStatus::Expired);
}

#[test]
fn only_a_live_row_grants_its_permission() {
    assert_eq!(
        granted_permission(SharePermission::Write, false, None, 10),
        Some(SharePermission::Write)
    );
    assert_eq!(
        granted_permission(SharePermission::Read, false, Some(11), 10),
        Some(SharePermission::Read)
    );
    assert_eq!(
        granted_permission(SharePermission::Write, false, Some(10), 10),
        None
    );
    assert_eq!(
        granted_permission(SharePermission::Write, true, None, 10),
        None
    );
}

#[test]
fn remaining_time_counts_down_and_floors_at_zero() {
    assert_eq!(remaining_secs(None, 100), None);
    assert_eq!(remaining_secs(Some(160), 100), Some(60));
    assert_eq!(remaining_secs(Some(100), 100), Some(0));
    assert_eq!(remaining_secs(Some(50), 100), Some(0));
}

#[test]
fn document_ids_match_the_server_rule() {
    assert!(is_valid_doc_id("note-1"));
    assert!(is_valid_doc_id("note_2.zh:7"));
    assert!(!is_valid_doc_id(""));
    assert!(!is_valid_doc_id("note/1"));
    assert!(!is_valid_doc_id("note 1"));
    assert!(!is_valid_doc_id(&"a".repeat(DOC_ID_MAX_LEN + 1)));
}

#[test]
fn http_links_accept_http_ws_and_normalise_the_scheme() {
    let token = mint_token();
    let plain = http_share_url("http://127.0.0.1:8787", &token).unwrap();
    assert_eq!(
        plain,
        format!(
            "http://127.0.0.1:8787{SHARE_HTTP_PATH}?token={}",
            token.expose()
        )
    );
    let from_ws = http_share_url("ws://127.0.0.1:8787/", &token).unwrap();
    assert_eq!(from_ws, plain);
    let secure = http_share_url("wss://notes.example.com", &token).unwrap();
    assert!(secure.starts_with("https://notes.example.com"));
    assert!(http_share_url("ftp://example.com", &token).is_err());
    assert!(http_share_url("example.com", &token).is_err());
    assert!(http_share_url("http://example.com?x=1", &token).is_err());
}

#[test]
fn sync_links_carry_the_document_and_use_a_ws_scheme() {
    let token = mint_token();
    let url = sync_share_url("https://notes.example.com/znotes", &token, Some("note-7")).unwrap();
    assert_eq!(
        url,
        format!(
            "wss://notes.example.com/znotes{SHARE_SYNC_PATH}?token={}&doc=note-7",
            token.expose()
        )
    );
    let no_doc = sync_share_url("ws://localhost:8787", &token, None).unwrap();
    assert!(!no_doc.contains("doc="));
    assert!(sync_share_url("http://localhost", &token, Some("bad/doc")).is_err());
}

#[test]
fn parsing_a_link_reconstructs_the_base_server_and_token() {
    let token = mint_token();
    for base in [
        "http://127.0.0.1:8787",
        "https://notes.example.com",
        "http://notes.example.com/znotes",
    ] {
        let url = http_share_url(base, &token).unwrap();
        let parsed = parse_share_link(&url).unwrap();
        assert_eq!(parsed.token, token, "{base}");
        assert_eq!(parsed.transport, ShareTransport::Http);
        assert_eq!(parsed.doc_id, None);
        assert_eq!(parsed.base_url, base);
        // The parsed link can be rebuilt byte-for-byte.
        assert_eq!(
            http_share_url(&parsed.base_url, &parsed.token).unwrap(),
            url
        );
    }

    let sync_token = mint_token();
    let sync_url = sync_share_url(
        "https://notes.example.com/znotes",
        &sync_token,
        Some("note:7"),
    )
    .unwrap();
    let parsed = parse_share_link(&sync_url).unwrap();
    assert_eq!(parsed.token, sync_token);
    assert_eq!(parsed.transport, ShareTransport::Sync);
    // A sync link keeps the WebSocket scheme it was built with.
    assert_eq!(parsed.base_url, "wss://notes.example.com/znotes");
    assert_eq!(parsed.doc_id.as_deref(), Some("note:7"));
}

#[test]
fn parsing_tolerates_fragments_trailing_slashes_and_encoded_documents() {
    let token = mint_token();
    let base = "http://127.0.0.1:8787";
    let with_fragment = format!("{}{SHARE_HTTP_PATH}?token={}#section", base, token.expose());
    let parsed = parse_share_link(&with_fragment).unwrap();
    assert_eq!(parsed.token, token);

    let trailing = format!("{base}{SHARE_HTTP_PATH}/?token={}", token.expose());
    assert_eq!(parse_share_link(&trailing).unwrap().base_url, base);

    let encoded = format!(
        "ws://127.0.0.1:8787{SHARE_SYNC_PATH}?token={}&doc=note%2D7",
        token.expose()
    );
    assert_eq!(
        parse_share_link(&encoded).unwrap().doc_id.as_deref(),
        Some("note-7")
    );
}

#[test]
fn malformed_links_are_rejected() {
    let token = mint_token();
    let good = token.expose();
    let cases = [
        String::new(),
        good.clone(),
        format!("ftp://example.com{SHARE_HTTP_PATH}?token={good}"),
        format!("http://example.com/other?token={good}"),
        format!("http://example.com{SHARE_HTTP_PATH}?tok={good}"),
        format!("http://example.com{SHARE_HTTP_PATH}?token="),
        format!("http://example.com{SHARE_HTTP_PATH}?token=bad"),
        format!("http://{SHARE_HTTP_PATH}?token={good}"),
        format!("ws://example.com{SHARE_SYNC_PATH}?token={good}&doc=bad%2Fdoc"),
        format!("http://example.com{SHARE_HTTP_PATH}"),
    ];
    for raw in cases {
        assert!(parse_share_link(&raw).is_err(), "should reject {raw:?}");
    }
}

#[test]
fn normalize_base_rejects_query_and_returns_the_requested_transport() {
    assert_eq!(
        normalize_base("ws://host:1/", ShareTransport::Http).unwrap(),
        "http://host:1"
    );
    assert_eq!(
        normalize_base("http://host:1", ShareTransport::Sync).unwrap(),
        "ws://host:1"
    );
    assert_eq!(
        normalize_base("wss://host", ShareTransport::Http).unwrap(),
        "https://host"
    );
    assert!(normalize_base("http://host#x", ShareTransport::Http).is_err());
    assert!(normalize_base("://host", ShareTransport::Http).is_err());
    assert!(normalize_base("file://host", ShareTransport::Http).is_err());
}
