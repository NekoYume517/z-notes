//! Integration tests for the client-side account session store
//! (`znotes_core::auth`).
//!
//! Covers the contract's "登录状态在客户端本地持久化，重启免登录": a written
//! session must re-read identically, a damaged file must degrade to "not signed
//! in" instead of failing, and clearing must leave nothing behind.

use znotes_core::auth::{AuthStore, SessionTokens};

const NOW: i64 = 1_700_000_000;

fn sample() -> SessionTokens {
    SessionTokens {
        user_id: "user-1".to_string(),
        device_id: "device-a".to_string(),
        access_token: "za1.aaaa.bbbb".to_string(),
        refresh_token: "zr1.cccc.dddd".to_string(),
        access_expires_at: NOW + 900,
        refresh_expires_at: NOW + 30 * 24 * 60 * 60,
    }
}

#[test]
fn save_then_reload_is_identical() {
    let dir = tempfile::tempdir().unwrap();
    let store = AuthStore::at_path(dir.path().join(".znotes").join("auth.toml"));

    // Nothing persisted yet: a fresh install is simply "not signed in".
    assert_eq!(store.load().unwrap(), None);

    store.save(&sample()).unwrap();
    // A *new* handle (simulating an app restart) sees exactly the same tokens.
    let reopened = AuthStore::at_path(store.path());
    assert_eq!(reopened.load().unwrap(), Some(sample()));

    // Overwriting replaces the previous session rather than merging it.
    let mut updated = sample();
    updated.access_token = "za1.eeee.ffff".to_string();
    store.save(&updated).unwrap();
    assert_eq!(store.load().unwrap(), Some(updated));
}

#[test]
fn corrupt_file_degrades_to_signed_out() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("auth.toml");
    let store = AuthStore::at_path(&path);

    std::fs::write(&path, b"this is definitely not toml {{{").unwrap();
    // A damaged cache must not be an error: treat it as "not signed in".
    assert_eq!(store.load().unwrap(), None);

    // A well-formed file from a newer build is likewise ignored, not fatal.
    std::fs::write(
        &path,
        b"version = 999\n[session]\nuser_id = \"u\"\ndevice_id = \"d\"\n\
          access_token = \"a\"\nrefresh_token = \"r\"\n\
          access_expires_at = 1\nrefresh_expires_at = 2\n",
    )
    .unwrap();
    assert_eq!(store.load().unwrap(), None);
}

#[test]
fn clear_leaves_nothing_behind() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("auth.toml");
    let store = AuthStore::at_path(&path);

    store.save(&sample()).unwrap();
    assert!(path.exists());

    store.clear().unwrap();
    assert_eq!(store.load().unwrap(), None);
    assert!(!path.exists(), "clear must remove the session file");

    // Clearing again is a harmless no-op.
    store.clear().unwrap();
}

#[test]
fn expired_refresh_token_is_cleared_on_load_active() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("auth.toml");
    let store = AuthStore::at_path(&path);

    let mut expired = sample();
    expired.refresh_expires_at = NOW - 1;
    store.save(&expired).unwrap();

    // Past the refresh deadline the cached login is dead: load_active clears it
    // and reports "no session" so the caller asks for a fresh sign-in.
    assert_eq!(store.load_active(NOW).unwrap(), None);
    assert!(!path.exists(), "expired session must be cleared from disk");

    // A still-valid session is returned untouched.
    store.save(&sample()).unwrap();
    assert_eq!(store.load_active(NOW).unwrap(), Some(sample()));
}

#[test]
fn session_inside_a_vault_lives_under_the_private_config_dir() {
    let dir = tempfile::tempdir().unwrap();
    let vault = znotes_core::Vault::open_or_create(dir.path()).unwrap();
    let store = AuthStore::in_vault(&vault);

    // Stored under `<vault>/.znotes/`, never in the note tree.
    assert!(store
        .path()
        .ends_with(std::path::Path::new(".znotes").join("auth.toml")));

    store.save(&sample()).unwrap();
    assert!(store.path().exists());
    assert_eq!(store.load().unwrap(), Some(sample()));
}
