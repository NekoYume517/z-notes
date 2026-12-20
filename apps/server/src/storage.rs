//! Server-side storage usage breakdown for the browser workspace's
//! 设置 → 存储 page.
//!
//! The browser has no local vault database, so the shared storage page asks
//! the server through the `storage_usage` RPC. This module derives the same
//! shape as the desktop `StorageUsageDto` from the account's vault snapshot
//! (notes) and the account's attachment rows:
//!
//! * **text** — note title + Markdown body bytes for every note in the
//!   account's snapshot;
//! * **attachment bytes** — the account's attachment rows, with a blob counted
//!   once per account when several rows of the same account share the same
//!   content hash (the underlying blob store itself is global and stores the
//!   bytes once across all accounts; this per-account view is the *reference*
//!   accounting shown to one user);
//! * **by folder** — root-level folder roll-up (nested folders aggregate into
//!   their top-level ancestor); a shared blob is charged to the first folder
//!   that references it so folder totals add up to the account total;
//! * **by type** — `text` / `image` / `video` / `file`, folding PDF / audio /
//!   generic files into `file` while `attachment_kinds` reports the detailed
//!   five-kind breakdown.
//!
//! Attachments whose `note_uid` no longer maps to a note in the snapshot land
//! in the synthetic `其他` bucket; notes directly under the root land in
//! `根目录笔记`. Nothing silently disappears from the totals.

use std::collections::{HashMap, HashSet};

use serde::Serialize;

use crate::store::VaultAttachmentMeta;
use crate::vault::{VaultFolder, VaultNote, VaultSnapshot};

/// Display string shown in the browser storage location card.
pub const SERVER_VAULT_PATH: &str = "服务器端（笔记保存在服务器）";

/// The four display buckets, in the order the charts render them.
pub const STORAGE_TYPE_KINDS: [&str; 4] = ["text", "image", "video", "file"];

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct StorageTypeUsage {
    pub kind: String,
    pub bytes: u64,
    pub count: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct StorageFolderUsage {
    pub title: String,
    pub bytes: u64,
    pub note_count: u32,
    pub attachment_count: u32,
    pub bytes_by_type: Vec<StorageTypeUsage>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct StorageAttachmentKindUsage {
    pub kind: String,
    pub bytes: u64,
    pub count: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct StorageUsage {
    pub vault_path: String,
    pub total_bytes: u64,
    pub note_bytes: u64,
    pub attachment_bytes: u64,
    pub db_bytes: u64,
    pub note_count: u32,
    pub attachment_count: u32,
    pub attachment_file_count: u32,
    pub by_type: Vec<StorageTypeUsage>,
    pub by_folder: Vec<StorageFolderUsage>,
    pub attachment_kinds: Vec<StorageAttachmentKindUsage>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
enum BucketKey {
    Folder(usize),
    RootNotes,
    Other,
}

const ATTACHMENT_KINDS: [&str; 5] = ["image", "pdf", "audio", "video", "file"];

fn kind_index(kind: &str) -> usize {
    ATTACHMENT_KINDS
        .iter()
        .position(|candidate| *candidate == kind)
        .unwrap_or(4)
}

/// Display bucket index for one attachment kind (pdf/audio/file -> file).
fn type_index_for_kind(kind: &str) -> usize {
    match kind {
        "image" => 1,
        "video" => 2,
        _ => 3,
    }
}

fn classify_attachment(mime: Option<&str>, name: &str) -> &'static str {
    let lowered = mime
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| crate::attachments::guess_mime(name))
        .to_ascii_lowercase();
    if lowered == "application/pdf" {
        "pdf"
    } else if lowered.starts_with("image/") {
        "image"
    } else if lowered.starts_with("audio/") {
        "audio"
    } else if lowered.starts_with("video/") {
        "video"
    } else {
        "file"
    }
}

fn folder_title(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        "未命名".to_string()
    } else {
        trimmed.to_string()
    }
}

struct BucketAcc {
    title: String,
    bytes: [u64; 4],
    note_count: u32,
    attachment_count: u32,
}

impl BucketAcc {
    fn new(title: String) -> Self {
        Self {
            title,
            bytes: [0; 4],
            note_count: 0,
            attachment_count: 0,
        }
    }
}

fn build_folder_positions(snapshot: &VaultSnapshot) -> HashMap<&str, usize> {
    snapshot
        .folders
        .iter()
        .enumerate()
        .map(|(index, folder)| (folder.uid.as_str(), index))
        .collect()
}

/// Resolve a node's root folder (if any) and title.
fn resolve_folder_key(
    note: &VaultNote,
    folders: &HashMap<&str, &VaultFolder>,
    positions: &HashMap<&str, usize>,
) -> BucketKey {
    let Some(mut parent) = note.parent_uid.as_deref() else {
        return BucketKey::RootNotes;
    };
    let mut seen: HashSet<&str> = HashSet::new();
    loop {
        if !seen.insert(parent) {
            return BucketKey::Other;
        }
        let Some(folder) = folders.get(parent) else {
            return BucketKey::Other;
        };
        match folder.parent_uid.as_deref() {
            None => {
                return positions
                    .get(folder.uid.as_str())
                    .copied()
                    .map(BucketKey::Folder)
                    .unwrap_or(BucketKey::Other);
            }
            Some(next) => parent = next,
        }
    }
}

/// Compute the storage breakdown for one account.
///
/// `attachments` are the account's `vault_attachments` rows; `db_bytes` is the
/// server database size reported by the store (`PRAGMA page_count *
/// page_size`). The underlying global blob table may hold fewer bytes than the
/// per-account attachment total when accounts share identical content; this
/// view is the account's reference-based usage.
pub fn account_storage_usage(
    snapshot: &VaultSnapshot,
    attachments: &[VaultAttachmentMeta],
    db_bytes: u64,
) -> StorageUsage {
    let folders: HashMap<&str, &VaultFolder> = snapshot
        .folders
        .iter()
        .map(|folder| (folder.uid.as_str(), folder))
        .collect();
    let positions = build_folder_positions(snapshot);
    let note_positions: HashMap<&str, usize> = snapshot
        .notes
        .iter()
        .enumerate()
        .map(|(index, note)| (note.uid.as_str(), index))
        .collect();

    let mut type_bytes = [0u64; 4];
    let mut type_counts = [0u32; 4];
    let mut buckets: HashMap<BucketKey, BucketAcc> = HashMap::new();
    let mut note_bytes = 0u64;
    let mut note_count = 0u64;
    let mut attachment_bytes = 0u64;
    let mut attachment_count = 0u64;
    let mut attachment_file_count = 0u64;

    // 1) Notes: title + Markdown body UTF-8 bytes.
    for note in &snapshot.notes {
        let bytes = (note.title.len() + note.markdown.len()) as u64;
        note_bytes += bytes;
        note_count += 1;
        type_bytes[0] += bytes;
        type_counts[0] += 1;
        let key = resolve_folder_key(note, &folders, &positions);
        let title = match key {
            BucketKey::Folder(index) => folder_title(&snapshot.folders[index].title),
            BucketKey::RootNotes => "根目录笔记".to_string(),
            BucketKey::Other => "其他".to_string(),
        };
        let entry = buckets.entry(key).or_insert_with(|| BucketAcc::new(title));
        entry.bytes[0] += bytes;
        entry.note_count += 1;
    }

    // 2) Attachments: per-account unique-by-(hash, size) bytes, row counts
    // everywhere.
    let mut seen_hashes: HashSet<(&str, i64)> = HashSet::new();
    let mut kind_bytes = [0u64; 5];
    let mut kind_counts = [0u32; 5];
    let mut kind_seen: [HashSet<(&str, i64)>; 5] = Default::default();
    for row in attachments {
        let size = row.size.max(0) as u64;
        attachment_count += 1;
        let kind = classify_attachment(row.mime.as_deref(), &row.name);
        let type_idx = type_index_for_kind(kind);
        type_counts[type_idx] += 1;
        let k_idx = kind_index(kind);
        kind_counts[k_idx] += 1;
        if kind_seen[k_idx].insert((row.hash.as_str(), row.size)) {
            kind_bytes[k_idx] += size;
        }
        let first_reference = seen_hashes.insert((row.hash.as_str(), row.size));
        if first_reference {
            attachment_bytes += size;
            attachment_file_count += 1;
            type_bytes[type_idx] += size;
        }
        let key = row
            .note_uid
            .as_deref()
            .and_then(|uid| note_positions.get(uid).copied())
            .map(|index| resolve_folder_key(&snapshot.notes[index], &folders, &positions))
            .unwrap_or(BucketKey::Other);
        let title = match key {
            BucketKey::Folder(index) => folder_title(&snapshot.folders[index].title),
            BucketKey::RootNotes => "根目录笔记".to_string(),
            BucketKey::Other => "其他".to_string(),
        };
        let entry = buckets.entry(key).or_insert_with(|| BucketAcc::new(title));
        entry.attachment_count += 1;
        if first_reference {
            entry.bytes[type_idx] += size;
        }
    }

    let by_type = (0..4)
        .map(|index| StorageTypeUsage {
            kind: STORAGE_TYPE_KINDS[index].to_string(),
            bytes: type_bytes[index],
            count: type_counts[index],
        })
        .collect();

    let attachment_kinds = ATTACHMENT_KINDS
        .iter()
        .enumerate()
        .filter(|(index, _)| kind_counts[*index] > 0)
        .map(|(index, kind)| StorageAttachmentKindUsage {
            kind: (*kind).to_string(),
            bytes: kind_bytes[index],
            count: kind_counts[index],
        })
        .collect();

    let mut by_folder: Vec<StorageFolderUsage> = buckets
        .into_values()
        .filter(|acc| {
            acc.note_count > 0 || acc.attachment_count > 0 || acc.bytes.iter().any(|b| *b > 0)
        })
        .map(|acc| {
            let bytes: u64 = acc.bytes.iter().sum();
            let bytes_by_type = (0..4)
                .map(|index| StorageTypeUsage {
                    kind: STORAGE_TYPE_KINDS[index].to_string(),
                    bytes: acc.bytes[index],
                    count: 0,
                })
                .collect();
            StorageFolderUsage {
                title: acc.title,
                bytes,
                note_count: acc.note_count,
                attachment_count: acc.attachment_count,
                bytes_by_type,
            }
        })
        .collect();
    by_folder.sort_by(|a, b| {
        b.bytes
            .cmp(&a.bytes)
            .then_with(|| b.note_count.cmp(&a.note_count))
            .then_with(|| b.attachment_count.cmp(&a.attachment_count))
            .then_with(|| a.title.cmp(&b.title))
    });

    StorageUsage {
        vault_path: SERVER_VAULT_PATH.to_string(),
        total_bytes: note_bytes + attachment_bytes,
        note_bytes,
        attachment_bytes,
        db_bytes,
        note_count: u32::try_from(note_count).unwrap_or(u32::MAX),
        attachment_count: u32::try_from(attachment_count).unwrap_or(u32::MAX),
        attachment_file_count: u32::try_from(attachment_file_count).unwrap_or(u32::MAX),
        by_type,
        by_folder,
        attachment_kinds,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn note(uid: &str, parent: Option<&str>, title: &str, markdown: &str) -> VaultNote {
        VaultNote {
            uid: uid.to_string(),
            parent_uid: parent.map(str::to_string),
            title: title.to_string(),
            markdown: markdown.to_string(),
            ..Default::default()
        }
    }

    fn folder(uid: &str, parent: Option<&str>, title: &str) -> VaultFolder {
        VaultFolder {
            uid: uid.to_string(),
            parent_uid: parent.map(str::to_string),
            title: title.to_string(),
            ..Default::default()
        }
    }

    fn meta(name: &str, hash: &str, mime: &str, size: i64, note_uid: Option<&str>) -> VaultAttachmentMeta {
        VaultAttachmentMeta {
            name: name.to_string(),
            hash: hash.to_string(),
            mime: Some(mime.to_string()),
            size,
            note_uid: note_uid.map(str::to_string),
            created_at: 0,
        }
    }

    #[test]
    fn aggregates_notes_attachments_types_and_nested_folders() {
        let snapshot = VaultSnapshot {
            folders: vec![
                folder("work", None, "工作"),
                folder("project", Some("work"), "项目"),
            ],
            notes: vec![
                note("n1", Some("project"), "计划", "hello world"),
                note("n2", Some("work"), "记录", "notes"),
            ],
            ..Default::default()
        };
        let attachments = vec![
            meta("pic.png", "h-img", "image/png", 100, Some("n1")),
            meta("pic-copy.png", "h-img", "image/png", 100, Some("n2")),
            meta("doc.pdf", "h-pdf", "application/pdf", 40, Some("n1")),
            meta("clip.mp4", "h-vid", "video/mp4", 30, None),
        ];
        let usage = account_storage_usage(&snapshot, &attachments, 4096);
        assert_eq!(usage.vault_path, SERVER_VAULT_PATH);
        assert_eq!(usage.note_count, 2);
        let expected_text = ("计划".len() + "hello world".len() + "记录".len() + "notes".len()) as u64;
        assert_eq!(usage.note_bytes, expected_text);
        assert_eq!(usage.attachment_count, 4);
        // Shared hash counted once per account: 100 + 40 + 30.
        assert_eq!(usage.attachment_file_count, 3);
        assert_eq!(usage.attachment_bytes, 170);
        assert_eq!(usage.total_bytes, expected_text + 170);
        assert_eq!(usage.db_bytes, 4096);
        let image = usage.by_type.iter().find(|row| row.kind == "image").unwrap();
        assert_eq!((image.bytes, image.count), (100, 2));
        let video = usage.by_type.iter().find(|row| row.kind == "video").unwrap();
        assert_eq!((video.bytes, video.count), (30, 1));
        let file = usage.by_type.iter().find(|row| row.kind == "file").unwrap();
        assert_eq!((file.bytes, file.count), (40, 1));
        let work = usage.by_folder.iter().find(|row| row.title == "工作").unwrap();
        assert_eq!(work.note_count, 2);
        assert_eq!(work.attachment_count, 3);
        // 工作 bucket gets notes + pic(once) + pdf; 其他 gets the note-less clip.
        assert_eq!(work.bytes, expected_text + 140);
        let other = usage.by_folder.iter().find(|row| row.title == "其他").unwrap();
        assert_eq!(other.bytes, 30);
        assert_eq!(usage.by_folder.iter().map(|row| row.bytes).sum::<u64>(), usage.total_bytes);
        assert!(usage.attachment_kinds.iter().any(|row| row.kind == "pdf"));
        assert!(usage.attachment_kinds.iter().any(|row| row.kind == "image"));
    }

    #[test]
    fn empty_account_reports_zeroes_in_a_stable_shape() {
        let usage = account_storage_usage(&VaultSnapshot::default(), &[], 0);
        assert_eq!(usage.total_bytes, 0);
        assert_eq!(usage.note_count, 0);
        assert_eq!(usage.attachment_count, 0);
        assert_eq!(usage.by_type.len(), 4);
        assert!(usage.by_folder.is_empty());
        assert!(usage.attachment_kinds.is_empty());
    }
}
