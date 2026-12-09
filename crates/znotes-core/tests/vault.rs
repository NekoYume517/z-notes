//! Integration tests for vault validation, path containment, and config I/O.

use std::fs;
use std::path::PathBuf;

use tempfile::tempdir;
use znotes_core::vault::{Config, Vault, VaultError};

#[test]
fn open_missing_directory_is_rejected() {
    let dir = tempdir().unwrap();
    let missing = dir.path().join("does-not-exist");

    match Vault::open(&missing) {
        Err(VaultError::NotFound(_)) => {}
        other => panic!("expected NotFound, got {other:?}"),
    }
}

#[test]
fn open_file_path_is_rejected_as_not_a_directory() {
    let dir = tempdir().unwrap();
    let file = dir.path().join("a-file.txt");
    fs::write(&file, b"x").unwrap();

    match Vault::open(&file) {
        Err(VaultError::NotADirectory(_)) => {}
        other => panic!("expected NotADirectory, got {other:?}"),
    }
}

#[test]
fn open_valid_directory_succeeds() {
    let dir = tempdir().unwrap();
    let vault = Vault::open(dir.path()).unwrap();
    assert_eq!(
        vault.root().to_path_buf(),
        dir.path().canonicalize().unwrap()
    );
}

#[test]
fn open_or_create_makes_directory() {
    let dir = tempdir().unwrap();
    let nested = dir.path().join("new-vault");
    assert!(!nested.exists());

    let vault = Vault::open_or_create(&nested).unwrap();
    assert!(nested.exists());
    assert_eq!(vault.root().to_path_buf(), nested.canonicalize().unwrap());
}

#[test]
fn rejects_parent_traversal() {
    let dir = tempdir().unwrap();
    let vault = Vault::open(dir.path()).unwrap();

    match vault.resolve("../evil.txt") {
        Err(VaultError::PathEscape(_)) => {}
        other => panic!("expected PathEscape for ../, got {other:?}"),
    }
    match vault.resolve("notes/../../escape.txt") {
        Err(VaultError::PathEscape(_)) => {}
        other => panic!("expected PathEscape for nested .., got {other:?}"),
    }
    match vault.resolve("a/../../b") {
        Err(VaultError::PathEscape(_)) => {}
        other => panic!("expected PathEscape for a/../../b, got {other:?}"),
    }
}

#[test]
fn rejects_absolute_paths() {
    let dir = tempdir().unwrap();
    let vault = Vault::open(dir.path()).unwrap();

    let absolute = if cfg!(windows) {
        PathBuf::from(r"C:\Windows\system.ini")
    } else {
        PathBuf::from("/etc/passwd")
    };

    match vault.resolve(&absolute) {
        Err(VaultError::PathEscape(_)) => {}
        other => panic!("expected PathEscape for absolute path, got {other:?}"),
    }
}

#[test]
fn resolves_normal_relative_path_inside_root() {
    let dir = tempdir().unwrap();
    let vault = Vault::open(dir.path()).unwrap();

    let resolved = vault.resolve("notes/today.md").unwrap();
    assert!(resolved.starts_with(vault.root()));
    assert_eq!(resolved, vault.root().join("notes").join("today.md"));

    // A `.` prefix is harmless and stays inside the root.
    let dotted = vault.resolve("./inbox/capture.md").unwrap();
    assert!(dotted.starts_with(vault.root()));
}

#[test]
fn rejects_symlink_escape() {
    // Only runnable where symlinks to directories can be created.
    let dir = tempdir().unwrap();
    let vault_dir = dir.path().join("vault");
    let outside = dir.path().join("outside");
    fs::create_dir_all(&vault_dir).unwrap();
    fs::create_dir_all(&outside).unwrap();

    let link = vault_dir.join("link");
    if !try_symlink_dir(&outside, &link) {
        // Platform did not permit creating a symlink (needs privilege on
        // Windows); nothing to assert.
        return;
    }

    let vault = Vault::open(&vault_dir).unwrap();
    match vault.resolve("link/escape.txt") {
        Err(VaultError::PathEscape(_)) => {}
        other => panic!("expected PathEscape for symlink escape, got {other:?}"),
    }
}

#[cfg(windows)]
fn try_symlink_dir(target: &std::path::Path, link: &std::path::Path) -> bool {
    std::os::windows::fs::symlink_dir(target, link).is_ok()
}

#[cfg(unix)]
fn try_symlink_dir(target: &std::path::Path, link: &std::path::Path) -> bool {
    std::os::unix::fs::symlink(target, link).is_ok()
}

#[test]
fn config_round_trip() {
    let dir = tempdir().unwrap();
    let vault = Vault::open(dir.path()).unwrap();

    let config = Config {
        version: 2,
        inbox_dir: "capture".to_string(),
        notes_dir: "journal".to_string(),
        autosave_interval_ms: 1_234,
        theme: "dark".to_string(),
    };
    vault.save_config(&config).unwrap();

    assert_eq!(vault.load_config().unwrap(), config);

    // The file lives at .znotes/config.toml and contains valid TOML.
    assert_eq!(
        vault.config_path(),
        vault.root().join(".znotes").join("config.toml")
    );
    let text = fs::read_to_string(vault.config_path()).unwrap();
    assert!(text.contains("autosave_interval_ms"));
    assert!(text.contains("theme"));

    // Overwriting the config is atomic and yields the new values.
    let updated = Config {
        theme: "light".to_string(),
        ..config
    };
    vault.save_config(&updated).unwrap();
    assert_eq!(vault.load_config().unwrap().theme, "light");
}

#[test]
fn load_missing_config_returns_default() {
    let dir = tempdir().unwrap();
    let vault = Vault::open(dir.path()).unwrap();

    assert_eq!(vault.load_config().unwrap(), Config::default());
}
