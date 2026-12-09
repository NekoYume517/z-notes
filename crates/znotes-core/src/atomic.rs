//! Crash-safe atomic file writes.
//!
//! The write path is always the same shape:
//!
//! 1. create a temporary file in the *destination directory* (same volume,
//!    so the final step can be a rename),
//! 2. write the payload and flush it,
//! 3. `fsync` the temporary file so its contents are durable,
//! 4. atomically swap it into place,
//! 5. `fsync` the containing directory on platforms where that is meaningful.
//!
//! On Unix the swap is a plain `rename`, which replaces an existing target
//! atomically. On Windows `std::fs::rename` refuses to overwrite an existing
//! file, so [`write_atomic`] uses `ReplaceFileW` and, if that fails, falls back
//! to a controlled backup + rename that restores the original on failure.

use std::fs::{self, File};
use std::io::{self, Write};
use std::path::{Path, PathBuf};

/// Atomically write `bytes` to `path`, replacing any existing file.
///
/// The target's parent directory must already exist. On success the file holds
/// exactly `bytes`; on failure the previous contents are left untouched.
pub fn write_atomic(path: &Path, bytes: &[u8]) -> io::Result<()> {
    write_atomic_with(path, |file| file.write_all(bytes))
}

/// Atomic write with a caller-supplied writer closure.
///
/// The closure receives the temporary file handle and may stream content into
/// it. If it returns an error the temporary file is discarded and the target is
/// never touched, which makes this suitable for testing failure paths (for
/// example an injected "disk full" error) without leaving the vault in a
/// partially written state.
pub fn write_atomic_with<F>(path: &Path, writer: F) -> io::Result<()>
where
    F: FnOnce(&mut File) -> io::Result<()>,
{
    let dir = match path.parent() {
        Some(parent) if !parent.as_os_str().is_empty() => parent.to_path_buf(),
        _ => PathBuf::from("."),
    };

    // Temporary file lives next to the target so the final step is a rename on
    // the same volume.
    let mut tmp = tempfile::NamedTempFile::new_in(&dir)?;
    writer(tmp.as_file_mut())?;
    tmp.as_file_mut().flush()?;
    // Durable contents before the swap.
    tmp.as_file().sync_all()?;

    // Close our write handle and stop the temporary file from auto-deleting;
    // ownership of the on-disk file now moves to the replacement step.
    let tmp_path = tmp.into_temp_path();
    let tmp_path = tmp_path.keep().map_err(|e| e.error)?;

    // On failure the target is untouched; make sure the temp file is removed so
    // a failed write never leaves debris in the user's vault.
    if let Err(err) = replace_file(path, &tmp_path) {
        let _ = fs::remove_file(&tmp_path);
        return Err(err);
    }

    sync_dir(&dir)?;
    Ok(())
}

/// Move `temp` onto `target`, replacing an existing file atomically where the
/// platform allows it.
fn replace_file(target: &Path, temp: &Path) -> io::Result<()> {
    #[cfg(not(windows))]
    {
        fs::rename(temp, target)
    }

    #[cfg(windows)]
    {
        if target.exists() {
            match replace_file_w(target, temp) {
                Ok(()) => Ok(()),
                Err(replace_err) => match backup_and_rename(target, temp) {
                    Ok(()) => Ok(()),
                    Err(fallback_err) => Err(io::Error::new(
                        replace_err.kind(),
                        format!(
                            "ReplaceFileW failed: {replace_err}; backup+rename fallback failed: {fallback_err}"
                        ),
                    )),
                },
            }
        } else {
            // No existing target, a plain rename is enough and is atomic.
            fs::rename(temp, target)
        }
    }
}

/// Windows `ReplaceFileW` wrapper. Requires that `target` already exists.
#[cfg(windows)]
fn replace_file_w(target: &Path, replacement: &Path) -> io::Result<()> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::{ReplaceFileW, REPLACEFILE_IGNORE_MERGE_ERRORS};

    fn wide(path: &Path) -> Vec<u16> {
        path.as_os_str().encode_wide().chain(std::iter::once(0)).collect()
    }

    let target_w = wide(target);
    let replacement_w = wide(replacement);

    // SAFETY: both pointers reference NUL-terminated wide strings that outlive
    // the call; the remaining arguments are documented as optional/null.
    let ok = unsafe {
        ReplaceFileW(
            target_w.as_ptr(),
            replacement_w.as_ptr(),
            std::ptr::null(),
            REPLACEFILE_IGNORE_MERGE_ERRORS,
            std::ptr::null(),
            std::ptr::null(),
        )
    };

    if ok != 0 {
        Ok(())
    } else {
        Err(io::Error::last_os_error())
    }
}

/// Controlled fallback for Windows when `ReplaceFileW` is unavailable: move the
/// existing target aside, put the new file in place, and restore the original
/// if the second rename fails.
#[cfg(windows)]
fn backup_and_rename(target: &Path, temp: &Path) -> io::Result<()> {
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::{SystemTime, UNIX_EPOCH};

    static COUNTER: AtomicU64 = AtomicU64::new(0);

    let dir = target.parent().ok_or_else(|| {
        io::Error::new(io::ErrorKind::InvalidInput, "target has no parent directory")
    })?;

    let nonce = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let seq = COUNTER.fetch_add(1, Ordering::Relaxed);
    let backup = dir.join(format!(".znotes-{}-{}-{}.bak", std::process::id(), nonce, seq));

    fs::rename(target, &backup)?;
    match fs::rename(temp, target) {
        Ok(()) => {
            let _ = fs::remove_file(&backup);
            Ok(())
        }
        Err(rename_err) => {
            // Best effort: put the original back so the target is never lost.
            let _ = fs::rename(&backup, target);
            Err(rename_err)
        }
    }
}

/// Persist the directory entry (the rename) on Unix. A no-op elsewhere.
#[cfg(unix)]
fn sync_dir(dir: &Path) -> io::Result<()> {
    File::open(dir)?.sync_all()
}

#[cfg(not(unix))]
fn sync_dir(_dir: &Path) -> io::Result<()> {
    Ok(())
}
