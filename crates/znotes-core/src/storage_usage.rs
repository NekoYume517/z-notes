//! Vault storage breakdown for the settings "存储" page.
//!
//! The numbers are derived from the index database (the single source of truth
//! since schema v7), never by stat'ing the rebuildable attachment cache:
//!
//! * **text** — note title plus every block's content, measured as UTF-8 bytes;
//! * **attachments** — each distinct payload (`blobs` row, or a legacy row key)
//!   counted once, classified into the four display buckets the settings page
//!   charts: `text`, `image`, `video` and `file` (audio, PDF and generic files
//!   are folded into `file`; the detailed five-kind breakdown is returned
//!   separately in [`StorageUsage::attachment_kinds`]);
//! * **by folder** — every root-level folder aggregates all notes and
//!   attachments in its subtree. A shared blob is charged to the first folder
//!   that references it so the folder totals add up to the global total.
//!
//! Notes and attachments in the recycle bin (soft-deleted rows) are reported in
//! their own `回收站` bucket, and rows without a resolvable root folder land in
//! `其他`, so nothing silently disappears from the totals.

use std::collections::{HashMap, HashSet};

use rusqlite::Connection;
use serde::{Deserialize, Serialize};

use crate::attachments::AttachmentKind;

/// The four display buckets, in the order the settings charts render them.
pub const STORAGE_TYPE_KINDS: [&str; 4] = ["text", "image", "video", "file"];

/// Bytes and item count for one display bucket.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct StorageTypeUsage {
    /// `text` | `image` | `video` | `file`.
    pub kind: String,
    /// Bytes in this bucket.
    pub bytes: u64,
    /// Notes for `text`; attachment rows for the attachment buckets.
    pub count: u32,
}

/// Usage for one root-level folder (its whole subtree rolled up).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct StorageFolderUsage {
    /// Folder title (falls back to `未命名` for a blank title), or one of the
    /// synthetic buckets `回收站`, `其他`, `根目录笔记`.
    pub title: String,
    /// Total bytes of the bucket (sum of `bytes_by_type`).
    pub bytes: u64,
    /// Number of notes in the subtree.
    pub note_count: u32,
    /// Number of attachment references in the subtree.
    pub attachment_count: u32,
    /// Fixed four-bucket breakdown (`text`, `image`, `video`, `file`).
    pub bytes_by_type: Vec<StorageTypeUsage>,
}

/// Detailed five-kind attachment breakdown (`image` / `pdf` / `audio` /
/// `video` / `file`); only kinds with at least one row are present.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct StorageAttachmentKindUsage {
    pub kind: String,
    pub bytes: u64,
    pub count: u32,
}

/// Complete storage breakdown for one vault database.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct StorageUsage {
    /// `note_bytes + attachment_bytes`.
    pub total_bytes: u64,
    /// Text bytes across all notes (including the recycle bin).
    pub note_bytes: u64,
    /// Unique attachment payload bytes.
    pub attachment_bytes: u64,
    /// Number of notes (including the recycle bin).
    pub note_count: u32,
    /// Number of attachment references (rows, not distinct payloads).
    pub attachment_count: u32,
    /// Number of distinct attachment payloads.
    pub attachment_file_count: u32,
    /// Fixed four-bucket breakdown.
    pub by_type: Vec<StorageTypeUsage>,
    /// Root-level folder roll-up, largest first; plus synthetic buckets when
    /// they carry anything.
    pub by_folder: Vec<StorageFolderUsage>,
    /// Detailed attachment kind breakdown.
    pub attachment_kinds: Vec<StorageAttachmentKindUsage>,
}

/// Strip the Windows verbatim namespace prefix for display.
///
/// `std::fs::canonicalize` on Windows returns `\\?\C:\…` (or
/// `\\?\UNC\server\share\…`); the settings page shows the friendly spelling
/// while the raw path stays valid for filesystem calls.
pub fn normalize_display_path(raw: &str) -> String {
    if let Some(rest) = raw.strip_prefix(r"\\?\UNC\") {
        format!(r"\\{rest}")
    } else if let Some(rest) = raw.strip_prefix(r"\\?\") {
        rest.to_string()
    } else {
        raw.to_string()
    }
}

#[derive(Debug, Clone)]
struct NodeInfo {
    parent_id: Option<i64>,
    node_type: String,
    title: String,
    deleted: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
enum BucketKey {
    Folder(i64),
    RootNotes,
    Trash,
    Other,
}

#[derive(Debug)]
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

/// Map an attachment kind onto the four display buckets.
fn type_index(kind: AttachmentKind) -> usize {
    match kind {
        AttachmentKind::Image => 1,
        AttachmentKind::Video => 2,
        AttachmentKind::Pdf | AttachmentKind::Audio | AttachmentKind::File => 3,
    }
}

const ATTACHMENT_KINDS: [AttachmentKind; 5] = [
    AttachmentKind::Image,
    AttachmentKind::Pdf,
    AttachmentKind::Audio,
    AttachmentKind::Video,
    AttachmentKind::File,
];

fn attachment_kind_index(kind: AttachmentKind) -> usize {
    ATTACHMENT_KINDS
        .iter()
        .position(|candidate| *candidate == kind)
        .unwrap_or(4)
}

fn folder_title(title: &str) -> String {
    let trimmed = title.trim();
    if trimmed.is_empty() {
        "未命名".to_string()
    } else {
        trimmed.to_string()
    }
}

/// Walk a node's ancestry to decide which root bucket owns it.
fn resolve_bucket(nodes: &HashMap<i64, NodeInfo>, node_id: i64) -> BucketKey {
    let Some(start) = nodes.get(&node_id) else {
        return BucketKey::Other;
    };
    let mut current_id = node_id;
    let mut current = start;
    let mut deleted = false;
    let mut seen: HashSet<i64> = HashSet::new();
    loop {
        if !seen.insert(current_id) {
            return BucketKey::Other;
        }
        if current.deleted {
            deleted = true;
        }
        match current.parent_id {
            None => {
                if deleted {
                    return BucketKey::Trash;
                }
                if current.node_type == "folder" {
                    return BucketKey::Folder(current_id);
                }
                if current.node_type == "note" {
                    return BucketKey::RootNotes;
                }
                return BucketKey::Other;
            }
            Some(parent_id) => match nodes.get(&parent_id) {
                Some(parent) => {
                    current_id = parent_id;
                    current = parent;
                }
                None => return BucketKey::Other,
            },
        }
    }
}

/// Aggregate storage bytes/counts overall, by display type and by root folder.
///
/// Pure read: the caller opens the database connection and adds file-level
/// numbers (the database file size, the vault path) in its DTO.
pub fn storage_usage(conn: &Connection) -> rusqlite::Result<StorageUsage> {
    let mut nodes: HashMap<i64, NodeInfo> = HashMap::new();
    {
        let mut stmt =
            conn.prepare("SELECT id, parent_id, type, title, deleted FROM nodes")?;
        let rows = stmt.query_map([], |row| {
            Ok((
                row.get::<_, i64>(0)?,
                NodeInfo {
                    parent_id: row.get(1)?,
                    node_type: row.get(2)?,
                    title: row.get(3)?,
                    deleted: row.get::<_, i64>(4)? != 0,
                },
            ))
        })?;
        for row in rows {
            let (id, info) = row?;
            nodes.insert(id, info);
        }
    }

    let mut type_bytes = [0u64; 4];
    let mut type_counts = [0u32; 4];
    let mut buckets: HashMap<BucketKey, BucketAcc> = HashMap::new();
    let mut note_bytes = 0u64;
    let mut attachment_bytes = 0u64;
    let mut note_count = 0u64;
    let mut attachment_count = 0u64;
    let mut attachment_file_count = 0u64;

    // 1) Note text: title bytes + sum of block content bytes.
    {
        let mut stmt = conn.prepare(
            "SELECT n.id, LENGTH(CAST(n.title AS BLOB)) + \
                    COALESCE(SUM(LENGTH(CAST(b.content AS BLOB))), 0) \
             FROM nodes n LEFT JOIN blocks b ON b.node_id = n.id \
             WHERE n.type = 'note' GROUP BY n.id ORDER BY n.id",
        )?;
        let rows = stmt.query_map([], |row| {
            Ok((row.get::<_, i64>(0)?, row.get::<_, i64>(1)?))
        })?;
        for row in rows {
            let (node_id, raw_bytes) = row?;
            let bytes = raw_bytes.max(0) as u64;
            note_bytes += bytes;
            note_count += 1;
            type_bytes[0] += bytes;
            type_counts[0] += 1;

            let key = resolve_bucket(&nodes, node_id);
            let entry = buckets.entry(key).or_insert_with(|| {
                BucketAcc::new(bucket_title(key, &nodes))
            });
            entry.bytes[0] += bytes;
            entry.note_count += 1;
        }
    }

    // 2) Attachments: unique blob bytes counted once, row counts everywhere.
    let mut seen_blobs: HashSet<String> = HashSet::new();
    let mut kind_bytes = [0u64; 5];
    let mut kind_counts = [0u32; 5];
    let mut kind_seen: [HashSet<String>; 5] = Default::default();
    {
        let mut stmt = conn.prepare(
            "SELECT a.node_id, COALESCE(b.mime, a.mime), COALESCE(b.size, a.size), \
                    COALESCE(a.blob_hash, 'row:' || a.id) \
             FROM attachments a LEFT JOIN blobs b ON b.hash = a.blob_hash \
             ORDER BY a.id",
        )?;
        let rows = stmt.query_map([], |row| {
            Ok((
                row.get::<_, i64>(0)?,
                row.get::<_, Option<String>>(1)?,
                row.get::<_, i64>(2)?,
                row.get::<_, String>(3)?,
            ))
        })?;
        for row in rows {
            let (node_id, mime, raw_size, blob_key) = row?;
            let size = raw_size.max(0) as u64;
            attachment_count += 1;

            let kind = AttachmentKind::from_mime(mime.as_deref());
            let type_idx = type_index(kind);
            type_counts[type_idx] += 1;

            let kind_idx = attachment_kind_index(kind);
            kind_counts[kind_idx] += 1;
            if kind_seen[kind_idx].insert(blob_key.clone()) {
                kind_bytes[kind_idx] += size;
            }

            let first_reference = seen_blobs.insert(blob_key);
            if first_reference {
                attachment_bytes += size;
                attachment_file_count += 1;
                type_bytes[type_idx] += size;
            }

            let key = resolve_bucket(&nodes, node_id);
            let entry = buckets.entry(key).or_insert_with(|| {
                BucketAcc::new(bucket_title(key, &nodes))
            });
            entry.attachment_count += 1;
            if first_reference {
                entry.bytes[type_idx] += size;
            }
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
            kind: kind.as_str().to_string(),
            bytes: kind_bytes[index],
            count: kind_counts[index],
        })
        .collect();

    let mut by_folder: Vec<StorageFolderUsage> = buckets
        .into_values()
        .filter(|acc| acc.note_count > 0 || acc.attachment_count > 0 || acc.bytes.iter().any(|b| *b > 0))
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

    Ok(StorageUsage {
        total_bytes: note_bytes + attachment_bytes,
        note_bytes,
        attachment_bytes,
        note_count: u32::try_from(note_count).unwrap_or(u32::MAX),
        attachment_count: u32::try_from(attachment_count).unwrap_or(u32::MAX),
        attachment_file_count: u32::try_from(attachment_file_count).unwrap_or(u32::MAX),
        by_type,
        by_folder,
        attachment_kinds,
    })
}

fn bucket_title(key: BucketKey, nodes: &HashMap<i64, NodeInfo>) -> String {
    match key {
        BucketKey::Folder(id) => nodes
            .get(&id)
            .map(|node| folder_title(&node.title))
            .unwrap_or_else(|| "未命名".to_string()),
        BucketKey::RootNotes => "根目录笔记".to_string(),
        BucketKey::Trash => "回收站".to_string(),
        BucketKey::Other => "其他".to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::normalize_display_path;

    #[test]
    fn strips_windows_verbatim_prefix_for_display() {
        assert_eq!(
            normalize_display_path(r"\\?\C:\Users\alice\AppData\Roaming\com.znotes.desktop\vault"),
            r"C:\Users\alice\AppData\Roaming\com.znotes.desktop\vault"
        );
        assert_eq!(
            normalize_display_path(r"\\?\UNC\server\share\notes"),
            r"\\server\share\notes"
        );
        assert_eq!(normalize_display_path(r"D:\Notes"), r"D:\Notes");
        assert_eq!(normalize_display_path("/home/alice/notes"), "/home/alice/notes");
    }
}
