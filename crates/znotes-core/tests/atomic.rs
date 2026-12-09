//! Integration tests for atomic writes, including the Windows-specific
//! scenarios called out in the contract: overwriting an existing target,
//! failing cleanly when the target is locked, and leaving no debris behind.

use std::fs;
use std::io::{self, Write};
use std::path::Path;

use tempfile::tempdir;
use znotes_core::{write_atomic, write_atomic_with};

fn dir_entries(dir: &Path) -> Vec<String> {
    let mut names: Vec<String> = fs::read_dir(dir)
        .unwrap()
        .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
        .collect();
    names.sort();
    names
}

#[test]
fn writes_new_file() {
    let dir = tempdir().unwrap();
    let target = dir.path().join("fresh.md");

    write_atomic(&target, b"hello world").unwrap();

    assert_eq!(fs::read(&target).unwrap(), b"hello world");
    assert_eq!(dir_entries(dir.path()), vec!["fresh.md".to_string()]);
}

#[test]
fn overwrites_existing_file() {
    let dir = tempdir().unwrap();
    let target = dir.path().join("note.md");
    fs::write(&target, b"old original contents").unwrap();

    write_atomic(&target, b"new contents that are a different length").unwrap();

    assert_eq!(
        fs::read(&target).unwrap(),
        b"new contents that are a different length"
    );
    // Exactly one file remains: no leftover temp/backup files.
    assert_eq!(dir_entries(dir.path()), vec!["note.md".to_string()]);
}

#[test]
fn overwrite_can_shrink_contents() {
    let dir = tempdir().unwrap();
    let target = dir.path().join("shrink.txt");
    fs::write(&target, b"a-very-long-initial-payload").unwrap();

    write_atomic(&target, b"tiny").unwrap();

    assert_eq!(fs::read(&target).unwrap(), b"tiny");
}

#[test]
fn writes_empty_content() {
    let dir = tempdir().unwrap();
    let target = dir.path().join("empty.md");
    fs::write(&target, b"had something").unwrap();

    write_atomic(&target, b"").unwrap();

    assert_eq!(fs::read(&target).unwrap(), b"");
}

#[test]
fn missing_parent_directory_errors() {
    let dir = tempdir().unwrap();
    let target = dir.path().join("no").join("such").join("file.md");

    let err = write_atomic(&target, b"x").unwrap_err();
    // Creating the temp file in a missing directory must fail, not silently
    // create intermediate directories.
    assert_eq!(err.kind(), io::ErrorKind::NotFound);
}

// Disk-full cannot be simulated portably, so these two tests stand in for it by
// injecting an I/O error mid-write: the temporary file must be discarded and the
// target (existing or absent) left exactly as it was.

#[test]
fn injected_write_error_keeps_existing_target_untouched() {
    let dir = tempdir().unwrap();
    let target = dir.path().join("doc.md");
    fs::write(&target, b"keep-me-please").unwrap();

    // Simulate a mid-write failure (e.g. disk full) after partial output.
    let err = write_atomic_with(&target, |file| {
        file.write_all(b"partial-garbage")?;
        Err(io::Error::other("simulated disk full"))
    })
    .unwrap_err();

    assert_eq!(err.kind(), io::ErrorKind::Other);
    assert_eq!(fs::read(&target).unwrap(), b"keep-me-please");
    // The partially written temp file must be cleaned up.
    assert_eq!(dir_entries(dir.path()), vec!["doc.md".to_string()]);
}

#[test]
fn injected_write_error_on_new_target_leaves_nothing() {
    let dir = tempdir().unwrap();
    let target = dir.path().join("never-created.md");

    let err = write_atomic_with(&target, |_file| {
        Err(io::Error::other("simulated failure"))
    })
    .unwrap_err();

    assert_eq!(err.kind(), io::ErrorKind::Other);
    assert!(!target.exists());
    assert!(dir_entries(dir.path()).is_empty());
}

#[cfg(windows)]
#[test]
fn fails_when_target_is_locked_then_recovers() {
    use std::os::windows::fs::OpenOptionsExt;

    let dir = tempdir().unwrap();
    let target = dir.path().join("locked.md");
    fs::write(&target, b"original").unwrap();

    // Hold an exclusive handle (share mode 0): no other open, rename, or
    // ReplaceFileW can touch the file while it is held.
    let guard = fs::OpenOptions::new()
        .read(true)
        .write(true)
        .share_mode(0)
        .open(&target)
        .unwrap();

    let result = write_atomic(&target, b"should not land");
    assert!(
        result.is_err(),
        "expected failure while target is exclusively locked"
    );

    // Original is preserved intact.
    drop(guard);
    assert_eq!(fs::read(&target).unwrap(), b"original");

    // Once the lock is released a normal atomic overwrite succeeds.
    write_atomic(&target, b"now it works").unwrap();
    assert_eq!(fs::read(&target).unwrap(), b"now it works");
    assert_eq!(dir_entries(dir.path()), vec!["locked.md".to_string()]);
}
