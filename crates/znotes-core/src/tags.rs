//! Hierarchical tags, tag metadata (colors) and tag × folder cross-filtering
//! (N18).
//!
//! The tag system splits into three concerns:
//!
//! * **Tag definitions and colors** live in a workspace file,
//!   `<vault>/.znotes/tags.json`, so a colour change never rewrites note
//!   frontmatter. [`TagRegistry`] owns that file.
//! * **Tag assignments** (which note carries which tag) live in the database as
//!   the `tags` multiselect attribute (`attributes` + `node_attr_values`), which
//!   keeps the index the single source of truth for querying.
//! * **Note frontmatter** stays human-editable: [`read_note_tags`] and
//!   [`write_note_tags`] parse and rewrite the `tags:` field while preserving
//!   every other frontmatter line and the body byte-for-byte.
//!
//! Tags are hierarchical paths such as `work/projects/z-notes`. Filtering a tag
//! also matches its descendants, so selecting `work` surfaces notes tagged
//! `work/projects` without extra bookkeeping. [`cross_filter`] intersects a tag
//! selection with an optional folder subtree and returns matching note ids.
//!
//! The crate intentionally has no `serde_json` dependency; the small
//! `tags.json` document is decoded with [`crate::db::view::parse_json`] and
//! encoded by hand below.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};

use rusqlite::{params, Connection};
use thiserror::Error;

use crate::db::view::{parse_json, Json, ViewError};
use crate::db::DbError;

/// Name of the attribute that stores a note's tag assignments.
pub const TAGS_ATTRIBUTE: &str = "tags";
/// Name of the attribute that records which tags a note's body currently
/// introduces with inline `#tag` syntax — the "inline-only" provenance set
/// (N79 rework). It is kept separate from [`TAGS_ATTRIBUTE`] so a hand
/// assignment can be distinguished from an inline one and never dropped by a
/// save.
pub const INLINE_TAGS_ATTRIBUTE: &str = "inline_tags";
/// File name of the workspace tag metadata document.
pub const TAGS_FILE_NAME: &str = "tags.json";

/// Errors produced by tag operations.
#[derive(Debug, Error)]
pub enum TagError {
    /// Invalid user input (empty path segment, duplicate tag, …).
    #[error("invalid input: {0}")]
    Invalid(String),
    /// A requested tag, note or node does not exist.
    #[error("{0} not found")]
    NotFound(String),
    /// Underlying SQLite failure (from a raw `rusqlite` call).
    #[error("sqlite error: {0}")]
    Sqlite(#[from] rusqlite::Error),
    /// Underlying database failure.
    #[error(transparent)]
    Db(#[from] DbError),
    /// Filesystem failure while reading or writing `tags.json`.
    #[error("io error: {0}")]
    Io(#[from] std::io::Error),
}

/// Convenience alias for tag results.
pub type TagResult<T> = Result<T, TagError>;

impl From<ViewError> for TagError {
    fn from(error: ViewError) -> Self {
        match error {
            ViewError::Invalid(message) => TagError::Invalid(message),
            ViewError::NotFound(what) => TagError::NotFound(what),
            ViewError::Sqlite(error) => TagError::Sqlite(error),
            ViewError::Db(error) => TagError::Db(error),
        }
    }
}

/* -------------------------------------------------------------------------- */
/* Path helpers                                                                */
/* -------------------------------------------------------------------------- */

/// Canonicalise a hierarchical tag path.
///
/// Segments are split on `/`, trimmed, and empty segments are rejected, so
/// `" work / projects "` becomes `"work/projects"` and `"a//b"` is an error.
/// Characters that would break the inline frontmatter list or the JSON document
/// (`,` `[` `]` and line breaks) are rejected as well.
pub fn normalize_tag(raw: &str) -> TagResult<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(TagError::Invalid("tag path must not be empty".into()));
    }
    let mut segments = Vec::new();
    for segment in trimmed.split('/') {
        let segment = segment.trim();
        if segment.is_empty() {
            return Err(TagError::Invalid(format!(
                "tag `{raw}` contains an empty path segment"
            )));
        }
        if segment
            .chars()
            .any(|ch| matches!(ch, ',' | '[' | ']' | '\n' | '\r'))
        {
            return Err(TagError::Invalid(format!(
                "tag `{raw}` contains a reserved character (, [ ] or newline)"
            )));
        }
        segments.push(segment);
    }
    Ok(segments.join("/"))
}

/// Whether `candidate` matches a selected tag `selected`, including descendants.
///
/// `work` matches `work`, `work/projects` and `work/projects/z-notes`, but not
/// `workshop`.
pub fn tag_matches(selected: &str, candidate: &str) -> bool {
    candidate == selected || candidate.starts_with(&format!("{selected}/"))
}

/// The path of the `tags.json` document that sits beside an index database.
pub fn tags_path_for_db(db_path: impl AsRef<Path>) -> PathBuf {
    match db_path.as_ref().parent() {
        Some(parent) => parent.join(TAGS_FILE_NAME),
        None => PathBuf::from(TAGS_FILE_NAME),
    }
}

/* -------------------------------------------------------------------------- */
/* Inline `#tag` extraction                                                    */
/* -------------------------------------------------------------------------- */

/// Whether `ch` may appear inside an inline tag body.
///
/// The body accepts any alphabetic or numeric Unicode scalar (so Latin letters,
/// digits and CJK ideographs / kana / hangul all qualify), plus `_` and `/` for
/// hierarchy.
fn is_inline_tag_body_char(ch: char) -> bool {
    ch.is_alphanumeric() || ch == '_' || ch == '/'
}

/// A purely numeric body (`#123`) is not a tag; everything else with at least
/// one body character is.
fn is_valid_inline_tag_body(body: &str) -> bool {
    !body.is_empty() && !body.chars().all(|ch| ch.is_ascii_digit())
}

/// The fence marker of a line (three or more backticks / tildes), if any.
fn fence_marker(line: &str) -> Option<(char, usize)> {
    let trimmed = line.trim_start();
    let mut chars = trimmed.chars();
    let first = chars.next()?;
    if first != '`' && first != '~' {
        return None;
    }
    let mut count = 1;
    for ch in chars {
        if ch == first {
            count += 1;
        } else {
            break;
        }
    }
    (count >= 3).then_some((first, count))
}

/// Mark the character positions of `chars` that belong to an inline code span.
///
/// A code span opens at a run of `n` backticks and closes at the next run of
/// exactly `n` (CommonMark); an unclosed opener is literal text. Delimiters and
/// their contents are both masked so a `#` anywhere inside is ignored.
fn inline_code_mask(chars: &[char]) -> Vec<bool> {
    let mut mask = vec![false; chars.len()];
    let mut index = 0;
    while index < chars.len() {
        if chars[index] != '`' {
            index += 1;
            continue;
        }
        let mut open_len = 0;
        while index + open_len < chars.len() && chars[index + open_len] == '`' {
            open_len += 1;
        }
        // Look for a closing run of exactly `open_len` backticks.
        let mut scan = index + open_len;
        let mut close: Option<(usize, usize)> = None;
        while scan < chars.len() {
            if chars[scan] == '`' {
                let mut run = 0;
                while scan + run < chars.len() && chars[scan + run] == '`' {
                    run += 1;
                }
                if run == open_len {
                    close = Some((scan, run));
                    break;
                }
                scan += run;
            } else {
                scan += 1;
            }
        }
        match close {
            Some((close_start, close_len)) => {
                for slot in &mut mask[index..close_start + close_len] {
                    *slot = true;
                }
                index = close_start + close_len;
            }
            None => index += open_len,
        }
    }
    mask
}

/// Extract the `#tag` / `#parent/child` references written in `text` (N79).
///
/// Recognition rules:
///
/// * `#` must start a line or follow whitespace, so URL fragments
///   (`https://x/#frag`), `word#frag` or `(#tag` never qualify.
/// * the body may contain letters, digits, CJK characters, `_` and `/`.
/// * `## heading` / `# heading` are not tags (the body is empty or starts with a
///   non-body character).
/// * a purely numeric body (`#123`) is not a tag.
/// * `#` inside a fenced code block or an inline code span is ignored.
///
/// Paths are normalised (see [`normalize_tag`]) and deduplicated in first-seen
/// order; invalid bodies (empty after trimming trailing `/`, or failing
/// normalisation) are skipped.
pub fn extract_inline_tags(text: &str) -> Vec<String> {
    let mut tags: Vec<String> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    let mut fence: Option<(char, usize)> = None;

    for line in text.lines() {
        if let Some((fence_char, fence_len)) = fence {
            if let Some((close_char, close_len)) = fence_marker(line) {
                if close_char == fence_char && close_len >= fence_len {
                    fence = None;
                }
            }
            continue;
        }
        if let Some(marker) = fence_marker(line) {
            fence = Some(marker);
            continue;
        }

        let chars: Vec<char> = line.chars().collect();
        let mask = inline_code_mask(&chars);
        let mut index = 0;
        while index < chars.len() {
            let in_code = mask.get(index).copied().unwrap_or(false);
            if chars[index] != '#' || in_code {
                index += 1;
                continue;
            }
            let preceded_ok = index == 0 || chars[index - 1].is_whitespace();
            if !preceded_ok {
                index += 1;
                continue;
            }
            let mut end = index + 1;
            while end < chars.len()
                && is_inline_tag_body_char(chars[end])
                && !mask.get(end).copied().unwrap_or(false)
            {
                end += 1;
            }
            let body: String = chars[index + 1..end].iter().collect();
            let body = body.trim_end_matches('/');
            if is_valid_inline_tag_body(body) {
                if let Ok(normalized) = normalize_tag(body) {
                    if seen.insert(normalized.clone()) {
                        tags.push(normalized);
                    }
                }
            }
            index = end;
        }
    }

    tags
}

/// Reconcile a note's stored tag assignments with the inline `#tag`s in `text`
/// (N79), without ever dropping a tag the user assigned by hand (N79 rework).
///
/// A tag can reach a note two ways:
///
/// * **inline** — the body contains `#tag`, so a save introduces the assignment;
/// * **manual** — the tag panel, note-list batch action or tree context menu
///   calls [`assign_tag`] (or the Tauri `assign_tag` command) without touching
///   the body.
///
/// The original implementation made the body the sole source of truth and
/// overwrote the whole assignment set with the body's tags, so a manual tag was
/// silently cleared by the next autosave. To tell the two apart each note
/// persists an **inline-only provenance set** in the [`INLINE_TAGS_ATTRIBUTE`]
/// attribute: the tags its body currently introduces. [`assign_tag`] removes a
/// path from that set, so any hand assignment is *pinned*. On each save:
///
/// * `body` — tags `text` currently mentions;
/// * `inline` — the stored inline-only set;
/// * `assigned` — the note's current assignment set.
///
/// The new assignment set keeps every manual tag, adds body tags that are
/// missing, and unassigns only tags that are **inline-only and no longer in the
/// body** (`inline - body`). The stored inline-only set becomes every body tag
/// that was already inline-only or is newly introduced and was not already
/// assigned by hand, so a later removal from the body clears only the tags the
/// body actually introduced.
///
/// Because [`assign_tag`] pins a manual tag, clearing a hand-assigned body tag
/// from the text keeps it assigned — the deliberate trade-off: **a tag added
/// from a panel never disappears because of a save**; to remove it, remove it in
/// the panel. A purely inline tag (never hand-assigned) is still unassigned when
/// its `#` reference is deleted, matching the previous behaviour.
///
/// A `#tag` written in the body is also given a definition in `tags.json` when
/// one is missing, so it shows up in `list_tags` (the tag tree and the editor's
/// `#` completion source) even though only the body introduced it.
pub fn sync_inline_tags(conn: &Connection, node_id: i64, text: &str) -> TagResult<Vec<String>> {
    let body = extract_inline_tags(text);
    let inline_before = stored_inline_tags(conn, node_id)?;
    let assigned_before = note_tags(conn, node_id)?;

    // Start from the current assignments so manual tags survive untouched, drop
    // the inline-only tags the body no longer mentions, then make sure every
    // body tag is present.
    let mut assigned_after = assigned_before.clone();
    assigned_after.retain(|tag| !(inline_before.contains(tag) && !body.contains(tag)));
    for tag in &body {
        if !assigned_after.contains(tag) {
            assigned_after.push(tag.clone());
        }
    }

    // The inline-only set for the next save: body tags that were already
    // inline-only, plus body tags that are newly introduced and were not
    // already assigned by hand (i.e. not pinned manual).
    let mut inline_after: Vec<String> = Vec::new();
    for tag in &body {
        let was_inline = inline_before.contains(tag);
        let was_manual = assigned_before.contains(tag) && !was_inline;
        if was_inline || !was_manual {
            inline_after.push(tag.clone());
        }
    }

    if assigned_after != assigned_before {
        set_note_tags(conn, node_id, &assigned_after)?;
    }
    if inline_after != inline_before {
        set_stored_inline_tags(conn, node_id, &inline_after)?;
    }

    // A `#tag` written only in the body must gain a definition so `list_tags`
    // and the editor's `#` completion can see it (N79 rework).
    register_inline_definitions(conn, &body);

    Ok(assigned_after)
}

/* -------------------------------------------------------------------------- */
/* Tag definitions                                                             */
/* -------------------------------------------------------------------------- */

/// One defined tag: its canonical path and optional colour (`#rrggbb`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TagDef {
    pub path: String,
    pub color: Option<String>,
}

/// The workspace tag catalogue backed by `tags.json`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TagRegistry {
    tags: Vec<TagDef>,
}

impl Default for TagRegistry {
    fn default() -> Self {
        Self::new()
    }
}

impl TagRegistry {
    /// An empty catalogue.
    pub fn new() -> Self {
        Self { tags: Vec::new() }
    }

    /// Load the catalogue from `path`; a missing or empty file is an empty
    /// catalogue rather than an error.
    pub fn load(path: impl AsRef<Path>) -> TagResult<Self> {
        let path = path.as_ref();
        if !path.exists() {
            return Ok(Self::new());
        }
        let text = std::fs::read_to_string(path)?;
        if text.trim().is_empty() {
            return Ok(Self::new());
        }
        let parsed = parse_json(&text)?;
        Self::from_json(&parsed)
    }

    /// Decode a catalogue from an already-parsed JSON document.
    fn from_json(value: &Json) -> TagResult<Self> {
        let entries = match value {
            Json::Object(entries) => entries,
            Json::Null => return Ok(Self::new()),
            _ => {
                return Err(TagError::Invalid(
                    "tags.json must be a JSON object".into(),
                ))
            }
        };
        let empty = Json::Array(Vec::new());
        let list = entries
            .iter()
            .find(|(key, _)| key == "tags")
            .map(|(_, value)| value)
            .unwrap_or(&empty);
        let items = match list {
            Json::Array(items) => items,
            Json::Null => return Ok(Self::new()),
            _ => {
                return Err(TagError::Invalid(
                    "tags.json `tags` must be an array".into(),
                ))
            }
        };

        let mut tags = Vec::new();
        let mut seen = HashSet::new();
        for item in items {
            let object = match item {
                Json::Object(entries) => entries,
                _ => {
                    return Err(TagError::Invalid(
                        "each tag definition must be an object".into(),
                    ))
                }
            };
            let raw_path = object
                .iter()
                .find(|(key, _)| key == "path")
                .and_then(|(_, value)| value.as_str())
                .ok_or_else(|| {
                    TagError::Invalid("a tag definition is missing its `path`".into())
                })?;
            let path = normalize_tag(raw_path)?;
            let color = object
                .iter()
                .find(|(key, _)| key == "color")
                .and_then(|(_, value)| value.as_str())
                .map(|value| value.trim().to_string())
                .filter(|value| !value.is_empty());
            if seen.insert(path.clone()) {
                tags.push(TagDef { path, color });
            }
        }
        tags.sort_by(|a, b| a.path.cmp(&b.path));
        Ok(Self { tags })
    }

    /// Serialize and atomically write the catalogue to `path`.
    pub fn save(&self, path: impl AsRef<Path>) -> TagResult<()> {
        let path = path.as_ref();
        if let Some(parent) = path.parent() {
            if !parent.as_os_str().is_empty() {
                std::fs::create_dir_all(parent)?;
            }
        }
        let mut out = String::from("{\n  \"version\": 1,\n  \"tags\": [");
        for (index, tag) in self.tags.iter().enumerate() {
            if index > 0 {
                out.push(',');
            }
            out.push_str("\n    { \"path\": ");
            encode_json_string(&tag.path, &mut out);
            if let Some(color) = &tag.color {
                out.push_str(", \"color\": ");
                encode_json_string(color, &mut out);
            }
            out.push_str(" }");
        }
        if self.tags.is_empty() {
            out.push_str("]\n}\n");
        } else {
            out.push_str("\n  ]\n}\n");
        }
        crate::atomic::write_atomic(path, out.as_bytes())?;
        Ok(())
    }

    /// All defined tag paths, sorted.
    pub fn paths(&self) -> Vec<String> {
        self.tags.iter().map(|tag| tag.path.clone()).collect()
    }

    /// Whether `path` (already normalised or not) is defined.
    pub fn contains(&self, path: &str) -> bool {
        self.tags.iter().any(|tag| tag.path == path)
    }

    /// The colour of a defined tag, if any.
    pub fn color_of(&self, path: &str) -> Option<&str> {
        self.tags
            .iter()
            .find(|tag| tag.path == path)
            .and_then(|tag| tag.color.as_deref())
    }

    /// Define a new tag. A duplicate path or a path whose descendant already
    /// exists (for example adding `work` when `work/x` is defined) is rejected,
    /// because the tree cannot hold two nodes at one path.
    pub fn create(&mut self, path: &str, color: Option<String>) -> TagResult<String> {
        let path = normalize_tag(path)?;
        if self.contains(&path) {
            return Err(TagError::Invalid(format!("tag `{path}` already exists")));
        }
        let color = color
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty());
        self.tags.push(TagDef { path: path.clone(), color });
        self.tags.sort_by(|a, b| a.path.cmp(&b.path));
        Ok(path)
    }

    /// Set or clear a tag's colour. The tag must already exist.
    pub fn set_color(&mut self, path: &str, color: Option<String>) -> TagResult<()> {
        let path = normalize_tag(path)?;
        let color = color
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty());
        let tag = self
            .tags
            .iter_mut()
            .find(|tag| tag.path == path)
            .ok_or_else(|| TagError::NotFound(format!("tag `{path}`")))?;
        tag.color = color;
        Ok(())
    }

    /// Rename a tag and all of its descendants, returning the `(old, new)`
    /// mapping for every affected path.
    pub fn rename(&mut self, old_path: &str, new_path: &str) -> TagResult<Vec<(String, String)>> {
        let old_path = normalize_tag(old_path)?;
        let new_path = normalize_tag(new_path)?;
        if !self.contains(&old_path) {
            return Err(TagError::NotFound(format!("tag `{old_path}`")));
        }
        if old_path == new_path {
            return Ok(Vec::new());
        }
        let affected: Vec<usize> = self
            .tags
            .iter()
            .enumerate()
            .filter(|(_, tag)| tag_matches(&old_path, &tag.path))
            .map(|(index, _)| index)
            .collect();

        // A rename must not collide with a tag outside the renamed subtree.
        let outside: HashSet<&str> = self
            .tags
            .iter()
            .enumerate()
            .filter(|(index, _)| !affected.contains(index))
            .map(|(_, tag)| tag.path.as_str())
            .collect();
        let mut mapping = Vec::with_capacity(affected.len());
        for &index in &affected {
            let suffix = &self.tags[index].path[old_path.len()..];
            let renamed = format!("{new_path}{suffix}");
            if outside.contains(renamed.as_str()) {
                return Err(TagError::Invalid(format!(
                    "renaming `{old_path}` to `{new_path}` would collide with `{renamed}`"
                )));
            }
            mapping.push((self.tags[index].path.clone(), renamed));
        }
        for (old, new) in &mapping {
            if let Some(tag) = self.tags.iter_mut().find(|tag| &tag.path == old) {
                tag.path = new.clone();
            }
        }
        self.tags.sort_by(|a, b| a.path.cmp(&b.path));
        Ok(mapping)
    }

    /// Delete a tag and every descendant, returning the removed paths.
    pub fn delete(&mut self, path: &str) -> TagResult<Vec<String>> {
        let path = normalize_tag(path)?;
        if !self.contains(&path) {
            return Err(TagError::NotFound(format!("tag `{path}`")));
        }
        let removed: Vec<String> = self
            .tags
            .iter()
            .filter(|tag| tag_matches(&path, &tag.path))
            .map(|tag| tag.path.clone())
            .collect();
        self.tags
            .retain(|tag| !tag_matches(&path, &tag.path));
        Ok(removed)
    }

    /// Build a nested tree. Implicit parents (`a` for a defined `a/b`) appear
    /// as nodes with no colour of their own.
    pub fn tree(&self) -> Vec<TagNode> {
        let mut roots: Vec<TagNode> = Vec::new();
        for tag in &self.tags {
            let segments: Vec<&str> = tag.path.split('/').collect();
            insert_into_tree(&mut roots, &segments, &tag.path, tag.color.clone());
        }
        sort_tree(&mut roots);
        roots
    }

    /// Flatten the tree depth-first, carrying each node's depth for indentation.
    ///
    /// `counts` maps a tag path to the number of notes tagged with it or any
    /// descendant; missing paths count as zero.
    pub fn flat_tree(&self, counts: &HashMap<String, i64>) -> Vec<TagEntry> {
        let tree = self.tree();
        let mut out = Vec::new();
        flatten_tree(&tree, 0, counts, &mut out);
        out
    }
}

/// A node of the nested tag tree.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TagNode {
    pub name: String,
    pub path: String,
    pub color: Option<String>,
    pub children: Vec<TagNode>,
}

/// One row of a flattened, depth-first tag listing.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TagEntry {
    pub path: String,
    pub name: String,
    pub depth: i32,
    pub color: Option<String>,
    pub count: i64,
}

fn insert_into_tree(
    nodes: &mut Vec<TagNode>,
    segments: &[&str],
    full_path: &str,
    color: Option<String>,
) {
    let Some((head, rest)) = segments.split_first() else {
        return;
    };
    let position = match nodes.iter().position(|node| node.name == *head) {
        Some(position) => position,
        None => {
            let path = if rest.is_empty() {
                full_path.to_string()
            } else {
                full_path
                    .split('/')
                    .take(full_path.split('/').count() - rest.len())
                    .collect::<Vec<_>>()
                    .join("/")
            };
            nodes.push(TagNode {
                name: (*head).to_string(),
                path,
                color: None,
                children: Vec::new(),
            });
            nodes.len() - 1
        }
    };
    if rest.is_empty() {
        nodes[position].color = color;
    } else {
        insert_into_tree(&mut nodes[position].children, rest, full_path, color);
    }
}

fn sort_tree(nodes: &mut Vec<TagNode>) {
    nodes.sort_by(|a, b| a.name.cmp(&b.name));
    for node in nodes {
        sort_tree(&mut node.children);
    }
}

fn flatten_tree(
    nodes: &[TagNode],
    depth: i32,
    counts: &HashMap<String, i64>,
    out: &mut Vec<TagEntry>,
) {
    for node in nodes {
        out.push(TagEntry {
            path: node.path.clone(),
            name: node.name.clone(),
            depth,
            color: node.color.clone(),
            count: counts.get(&node.path).copied().unwrap_or(0),
        });
        flatten_tree(&node.children, depth + 1, counts, out);
    }
}

/* -------------------------------------------------------------------------- */
/* Frontmatter read / write                                                    */
/* -------------------------------------------------------------------------- */

/// Read the tags declared in a note's frontmatter.
pub fn read_note_tags(document: &str) -> Vec<String> {
    crate::md::parse_frontmatter(document).tags
}

/// Rewrite the `tags:` field of a note's frontmatter, preserving all other
/// frontmatter lines and the body exactly. Creates a frontmatter block when the
/// document has none.
pub fn write_note_tags(document: &str, tags: &[String]) -> TagResult<String> {
    let mut normalised = Vec::new();
    for tag in tags {
        let tag = normalize_tag(tag)?;
        if !normalised.contains(&tag) {
            normalised.push(tag);
        }
    }
    let tags_line = encode_tags_line(&normalised);

    match split_frontmatter(document) {
        Some((bom, block, body)) => {
            let mut kept: Vec<String> = Vec::new();
            let mut index = 0;
            while index < block.len() {
                let line = &block[index];
                let trimmed = line.trim();
                let is_tags_key = trimmed
                    .split_once(':')
                    .map(|(key, _)| key.trim() == "tags")
                    .unwrap_or(false);
                if is_tags_key {
                    index += 1;
                    // Drop the block-sequence items that belonged to `tags:`.
                    while index < block.len() {
                        let next = block[index].trim_start();
                        if next.starts_with("- ") || next == "-" {
                            index += 1;
                        } else {
                            break;
                        }
                    }
                    continue;
                }
                kept.push(line.clone());
                index += 1;
            }
            kept.push(tags_line);

            let mut out = String::new();
            if bom {
                out.push('\u{feff}');
            }
            out.push_str("---\n");
            for line in kept {
                out.push_str(&line);
                out.push('\n');
            }
            out.push_str("---\n");
            out.push_str(&body);
            Ok(out)
        }
        None => {
            let (bom, body) = match document.strip_prefix('\u{feff}') {
                Some(rest) => (true, rest),
                None => (false, document),
            };
            let mut out = String::new();
            if bom {
                out.push('\u{feff}');
            }
            out.push_str("---\n");
            out.push_str(&tags_line);
            out.push('\n');
            out.push_str("---\n");
            out.push_str(body);
            Ok(out)
        }
    }
}

/// Split a document into `(had_bom, frontmatter_lines, body)`. Returns `None`
/// when there is no well-formed frontmatter block.
fn split_frontmatter(document: &str) -> Option<(bool, Vec<String>, String)> {
    let (bom, scan_start) = if document.starts_with('\u{feff}') {
        (true, '\u{feff}'.len_utf8())
    } else {
        (false, 0)
    };
    let rest = &document[scan_start..];
    let mut first_line = true;
    let mut offset = 0usize;
    let mut block: Vec<String> = Vec::new();
    let mut body_start: Option<usize> = None;

    for line in rest.split_inclusive('\n') {
        let content = line.trim_end_matches(['\r', '\n']);
        if first_line {
            first_line = false;
            if content.trim_end() != "---" {
                return None;
            }
            offset += line.len();
            continue;
        }
        if content.trim_end() == "---" || content.trim_end() == "..." {
            body_start = Some(offset + line.len());
            break;
        }
        block.push(content.to_string());
        offset += line.len();
    }

    let body_start = body_start?;
    Some((bom, block, rest[body_start..].to_string()))
}

/// Encode a tag list as a frontmatter `tags: [...]` line.
fn encode_tags_line(tags: &[String]) -> String {
    let mut out = String::from("tags: [");
    for (index, tag) in tags.iter().enumerate() {
        if index > 0 {
            out.push_str(", ");
        }
        out.push_str(tag);
    }
    out.push(']');
    out
}

/* -------------------------------------------------------------------------- */
/* Database assignments                                                        */
/* -------------------------------------------------------------------------- */

/// Ensure the global `tags` attribute exists and return its id.
fn ensure_tags_attribute(conn: &Connection) -> TagResult<i64> {
    if let Some(attribute) = crate::db::attr::get_attribute_by_name(conn, TAGS_ATTRIBUTE)? {
        return Ok(attribute.id);
    }
    conn.execute(
        "INSERT INTO attributes (uid, name, type, options) VALUES (?1, ?2, 'multiselect', '[]')",
        params![crate::db::new_uid(), TAGS_ATTRIBUTE],
    )?;
    Ok(conn.last_insert_rowid())
}

/// The tags assigned to a note, in assignment order.
pub fn note_tags(conn: &Connection, node_id: i64) -> TagResult<Vec<String>> {
    let Some(attribute) = crate::db::attr::get_attribute_by_name(conn, TAGS_ATTRIBUTE)? else {
        return Ok(Vec::new());
    };
    let raw: Option<String> = conn
        .query_row(
            "SELECT value FROM node_attr_values WHERE node_id = ?1 AND attribute_id = ?2",
            params![node_id, attribute.id],
            |row| row.get(0),
        )
        .ok();
    let Some(raw) = raw else {
        return Ok(Vec::new());
    };
    decode_string_array(&raw)
}

/// Replace a note's tag set, deleting the row when the set is empty.
fn set_note_tags(conn: &Connection, node_id: i64, tags: &[String]) -> TagResult<()> {
    let attribute_id = ensure_tags_attribute(conn)?;
    if tags.is_empty() {
        conn.execute(
            "DELETE FROM node_attr_values WHERE node_id = ?1 AND attribute_id = ?2",
            params![node_id, attribute_id],
        )?;
        return Ok(());
    }
    let encoded = encode_string_array(tags);
    conn.execute(
        "INSERT INTO node_attr_values (node_id, attribute_id, value) VALUES (?1, ?2, ?3) \
         ON CONFLICT(node_id, attribute_id) DO UPDATE SET value = excluded.value",
        params![node_id, attribute_id, encoded],
    )?;
    Ok(())
}

/// Ensure the global `inline_tags` attribute exists and return its id.
fn ensure_inline_tags_attribute(conn: &Connection) -> TagResult<i64> {
    if let Some(attribute) = crate::db::attr::get_attribute_by_name(conn, INLINE_TAGS_ATTRIBUTE)? {
        return Ok(attribute.id);
    }
    conn.execute(
        "INSERT INTO attributes (uid, name, type, options) VALUES (?1, ?2, 'multiselect', '[]')",
        params![crate::db::new_uid(), INLINE_TAGS_ATTRIBUTE],
    )?;
    Ok(conn.last_insert_rowid())
}

/// The inline-only provenance set recorded for a note, or empty when none.
///
/// Reading never creates the attribute, so a vault that has never saved an
/// inline tag pays nothing beyond one lookup.
fn stored_inline_tags(conn: &Connection, node_id: i64) -> TagResult<Vec<String>> {
    let Some(attribute) = crate::db::attr::get_attribute_by_name(conn, INLINE_TAGS_ATTRIBUTE)?
    else {
        return Ok(Vec::new());
    };
    let raw: Option<String> = conn
        .query_row(
            "SELECT value FROM node_attr_values WHERE node_id = ?1 AND attribute_id = ?2",
            params![node_id, attribute.id],
            |row| row.get(0),
        )
        .ok();
    match raw {
        Some(raw) => decode_string_array(&raw),
        None => Ok(Vec::new()),
    }
}

/// Replace a note's inline-only provenance set, dropping the row when empty.
fn set_stored_inline_tags(conn: &Connection, node_id: i64, tags: &[String]) -> TagResult<()> {
    let attribute_id = ensure_inline_tags_attribute(conn)?;
    if tags.is_empty() {
        conn.execute(
            "DELETE FROM node_attr_values WHERE node_id = ?1 AND attribute_id = ?2",
            params![node_id, attribute_id],
        )?;
        return Ok(());
    }
    conn.execute(
        "INSERT INTO node_attr_values (node_id, attribute_id, value) VALUES (?1, ?2, ?3) \
         ON CONFLICT(node_id, attribute_id) DO UPDATE SET value = excluded.value",
        params![node_id, attribute_id, encode_string_array(tags)],
    )?;
    Ok(())
}

/// Ensure every tag in `tags` has a definition in the vault's `tags.json`, so a
/// tag introduced only by a note body is visible to `list_tags` and the editor's
/// `#` completion (N79 rework).
///
/// Best-effort, matching the rest of the tag-sync side effects: an in-memory
/// database (no `tags.json` beside it) or an unreadable file leaves the
/// assignment intact, and a path that collides with an existing descendant is
/// skipped — the implicit parent already appears in the tree, so nothing is
/// lost. Definitions are validated and normalised through [`TagRegistry::create`]
/// exactly like the `create_tag` command.
fn register_inline_definitions(conn: &Connection, tags: &[String]) {
    if tags.is_empty() {
        return;
    }
    let Some(db_path) = conn.path() else {
        return;
    };
    if db_path.is_empty() {
        // Temporary / in-memory database: there is no tags.json beside it.
        return;
    }
    let registry_path = tags_path_for_db(db_path);
    let Ok(mut registry) = TagRegistry::load(&registry_path) else {
        return;
    };
    let mut changed = false;
    for tag in tags {
        if !registry.contains(tag) && registry.create(tag, None).is_ok() {
            changed = true;
        }
    }
    if changed {
        let _ = registry.save(&registry_path);
    }
}

/// Assign a tag to a note (idempotent) and return the note's updated tag set.
///
/// A hand assignment is *pinned*: the path is removed from the note's
/// inline-only provenance set, so a later save that drops `#tag` from the body
/// keeps the tag assigned. Only a manual removal (this module's
/// [`unassign_tag`] / the tag panel) clears it.
pub fn assign_tag(conn: &Connection, node_id: i64, tag: &str) -> TagResult<Vec<String>> {
    ensure_note(conn, node_id)?;
    let tag = normalize_tag(tag)?;
    let mut tags = note_tags(conn, node_id)?;
    if !tags.iter().any(|existing| existing == &tag) {
        tags.push(tag.clone());
    }
    set_note_tags(conn, node_id, &tags)?;

    let mut inline = stored_inline_tags(conn, node_id)?;
    if inline.iter().any(|existing| existing == &tag) {
        inline.retain(|existing| existing != &tag);
        set_stored_inline_tags(conn, node_id, &inline)?;
    }
    Ok(tags)
}

/// Remove a tag from a note (idempotent) and return the updated tag set.
pub fn unassign_tag(conn: &Connection, node_id: i64, tag: &str) -> TagResult<Vec<String>> {
    ensure_note(conn, node_id)?;
    let tag = normalize_tag(tag)?;
    let mut tags = note_tags(conn, node_id)?;
    tags.retain(|existing| existing != &tag);
    set_note_tags(conn, node_id, &tags)?;
    Ok(tags)
}

fn ensure_note(conn: &Connection, node_id: i64) -> TagResult<()> {
    let exists: Option<i64> = conn
        .query_row(
            "SELECT id FROM nodes WHERE id = ?1 AND deleted = 0 AND type = 'note'",
            [node_id],
            |row| row.get(0),
        )
        .ok();
    match exists {
        Some(_) => Ok(()),
        None => Err(TagError::NotFound(format!("note {node_id}"))),
    }
}

/// Note counts per tag path, aggregating descendants into their ancestors.
pub fn tag_counts(conn: &Connection) -> TagResult<HashMap<String, i64>> {
    let assignments = load_assignments(conn)?;
    let mut counts: HashMap<String, i64> = HashMap::new();
    for tags in assignments.values() {
        let mut seen = HashSet::new();
        for tag in tags {
            let segments: Vec<&str> = tag.split('/').collect();
            for end in 1..=segments.len() {
                let prefix = segments[..end].join("/");
                if seen.insert(prefix.clone()) {
                    *counts.entry(prefix).or_insert(0) += 1;
                }
            }
        }
    }
    Ok(counts)
}

/// Rewrite stored assignments when tags are renamed. `mapping` holds
/// `(old, new)` pairs, longest old path first is not required because each tag
/// path is matched exactly against one mapping entry.
pub fn rename_assignments(
    conn: &Connection,
    mapping: &[(String, String)],
) -> TagResult<()> {
    if mapping.is_empty() {
        return Ok(());
    }
    let Some(attribute) = crate::db::attr::get_attribute_by_name(conn, TAGS_ATTRIBUTE)? else {
        return Ok(());
    };
    let rows: Vec<(i64, String)> = {
        let mut stmt = conn.prepare(
            "SELECT node_id, value FROM node_attr_values WHERE attribute_id = ?1",
        )?;
        let mapped = stmt.query_map([attribute.id], |row| {
            Ok((row.get::<_, i64>(0)?, row.get::<_, String>(1)?))
        })?;
        mapped.collect::<rusqlite::Result<Vec<_>>>()?
    };
    for (node_id, raw) in rows {
        let mut tags = decode_string_array(&raw)?;
        let mut changed = false;
        for tag in tags.iter_mut() {
            if let Some((_, new)) = mapping.iter().find(|(old, _)| old == tag) {
                *tag = new.clone();
                changed = true;
            }
        }
        if changed {
            let mut deduped: Vec<String> = Vec::new();
            for tag in tags {
                if !deduped.contains(&tag) {
                    deduped.push(tag);
                }
            }
            write_raw_assignment(conn, node_id, attribute.id, &deduped)?;
        }
    }
    Ok(())
}

/// Remove stored assignments for deleted tag paths.
pub fn delete_assignments(conn: &Connection, removed: &[String]) -> TagResult<()> {
    if removed.is_empty() {
        return Ok(());
    }
    let Some(attribute) = crate::db::attr::get_attribute_by_name(conn, TAGS_ATTRIBUTE)? else {
        return Ok(());
    };
    let rows: Vec<(i64, String)> = {
        let mut stmt = conn.prepare(
            "SELECT node_id, value FROM node_attr_values WHERE attribute_id = ?1",
        )?;
        let mapped = stmt.query_map([attribute.id], |row| {
            Ok((row.get::<_, i64>(0)?, row.get::<_, String>(1)?))
        })?;
        mapped.collect::<rusqlite::Result<Vec<_>>>()?
    };
    for (node_id, raw) in rows {
        let tags = decode_string_array(&raw)?;
        let kept: Vec<String> = tags
            .into_iter()
            .filter(|tag| !removed.iter().any(|gone| gone == tag))
            .collect();
        write_raw_assignment(conn, node_id, attribute.id, &kept)?;
    }
    Ok(())
}

fn write_raw_assignment(
    conn: &Connection,
    node_id: i64,
    attribute_id: i64,
    tags: &[String],
) -> TagResult<()> {
    if tags.is_empty() {
        conn.execute(
            "DELETE FROM node_attr_values WHERE node_id = ?1 AND attribute_id = ?2",
            params![node_id, attribute_id],
        )?;
    } else {
        conn.execute(
            "UPDATE node_attr_values SET value = ?1 WHERE node_id = ?2 AND attribute_id = ?3",
            params![encode_string_array(tags), node_id, attribute_id],
        )?;
    }
    Ok(())
}

/* -------------------------------------------------------------------------- */
/* Cross-filter                                                                */
/* -------------------------------------------------------------------------- */

/// How several selected tags combine in [`cross_filter_with_mode`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TagMatchMode {
    /// Every selected tag must match (AND, the historical default).
    All,
    /// Any selected tag may match (OR).
    Any,
}

/// Intersect a tag selection with a folder subtree and return matching note ids.
///
/// * `tags` — selected tag paths. A selected tag also matches notes tagged with
///   any descendant (`work` matches `work/projects`). Every selected tag must
///   match (AND); an empty selection matches every note in scope.
/// * `scope` — a tree node id; only that node's subtree is searched (a note
///   matches when it is inside the subtree). `None` searches the whole vault.
///
/// Results are sorted ascending and limited to non-deleted notes.
pub fn cross_filter(
    conn: &Connection,
    tags: &[String],
    scope: Option<i64>,
) -> TagResult<Vec<i64>> {
    cross_filter_with_mode(conn, tags, scope, TagMatchMode::All)
}

/// Like [`cross_filter`], with a selectable AND (`All`) or OR (`Any`) match
/// mode for multiple selected tags. An empty selection matches every note in
/// scope under either mode (just as the AND default always did).
pub fn cross_filter_with_mode(
    conn: &Connection,
    tags: &[String],
    scope: Option<i64>,
    mode: TagMatchMode,
) -> TagResult<Vec<i64>> {
    let mut selected = Vec::new();
    for tag in tags {
        let tag = normalize_tag(tag)?;
        if !selected.contains(&tag) {
            selected.push(tag);
        }
    }

    let scope_ids = scope_nodes(conn, scope)?;
    let assignments = load_assignments(conn)?;

    let mut matches: Vec<i64> = Vec::new();
    for note_id in scope_ids {
        let note_tags = assignments.get(&note_id);
        let is_match = match mode {
            TagMatchMode::All => selected.iter().all(|wanted| match note_tags {
                Some(tags) => tags.iter().any(|candidate| tag_matches(wanted, candidate)),
                None => false,
            }),
            TagMatchMode::Any => {
                selected.is_empty()
                    || selected.iter().any(|wanted| match note_tags {
                        Some(tags) => tags.iter().any(|candidate| tag_matches(wanted, candidate)),
                        None => false,
                    })
            }
        };
        if is_match {
            matches.push(note_id);
        }
    }
    matches.sort_unstable();
    Ok(matches)
}

/// The non-deleted note ids inside `scope` (the subtree rooted at that node).
fn scope_nodes(conn: &Connection, scope: Option<i64>) -> TagResult<Vec<i64>> {
    let mut stmt = conn.prepare("SELECT id, parent_id FROM nodes WHERE deleted = 0")?;
    let rows = stmt
        .query_map([], |row| {
            Ok((row.get::<_, i64>(0)?, row.get::<_, Option<i64>>(1)?))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;

    let notes: HashSet<i64> = {
        let mut stmt =
            conn.prepare("SELECT id FROM nodes WHERE deleted = 0 AND type = 'note'")?;
        let collected = stmt
            .query_map([], |row| row.get::<_, i64>(0))?
            .collect::<rusqlite::Result<HashSet<_>>>()?;
        collected
    };

    let Some(scope) = scope else {
        let mut all: Vec<i64> = notes.into_iter().collect();
        all.sort_unstable();
        return Ok(all);
    };
    if !rows.iter().any(|(id, _)| *id == scope) {
        return Err(TagError::NotFound(format!("node {scope}")));
    }

    // Children index, then breadth-first walk from the scope node.
    let mut children: HashMap<Option<i64>, Vec<i64>> = HashMap::new();
    for (id, parent) in rows {
        children.entry(parent).or_default().push(id);
    }
    let mut visited = HashSet::new();
    let mut stack = vec![scope];
    let mut result = Vec::new();
    while let Some(id) = stack.pop() {
        if !visited.insert(id) {
            continue;
        }
        if notes.contains(&id) {
            result.push(id);
        }
        if let Some(kids) = children.get(&Some(id)) {
            stack.extend(kids.iter().copied());
        }
    }
    result.sort_unstable();
    Ok(result)
}

/// Load every note's tag assignments as `note_id -> [tags]`.
fn load_assignments(conn: &Connection) -> TagResult<HashMap<i64, Vec<String>>> {
    let Some(attribute) = crate::db::attr::get_attribute_by_name(conn, TAGS_ATTRIBUTE)? else {
        return Ok(HashMap::new());
    };
    let mut stmt = conn.prepare(
        "SELECT node_id, value FROM node_attr_values WHERE attribute_id = ?1",
    )?;
    let rows = stmt.query_map([attribute.id], |row| {
        Ok((row.get::<_, i64>(0)?, row.get::<_, Option<String>>(1)?))
    })?;

    let mut assignments = HashMap::new();
    for row in rows {
        let (node_id, value) = row?;
        let Some(value) = value else { continue };
        if let Ok(tags) = decode_string_array(&value) {
            if !tags.is_empty() {
                assignments.insert(node_id, tags);
            }
        }
    }
    Ok(assignments)
}

/* -------------------------------------------------------------------------- */
/* JSON helpers                                                                */
/* -------------------------------------------------------------------------- */

fn decode_string_array(raw: &str) -> TagResult<Vec<String>> {
    let parsed = parse_json(raw)?;
    match parsed {
        Json::Array(items) => {
            let mut out = Vec::new();
            for item in items {
                let value = item.as_str().ok_or_else(|| {
                    TagError::Invalid("tag assignment entries must be strings".into())
                })?;
                out.push(value.to_string());
            }
            Ok(out)
        }
        Json::Null => Ok(Vec::new()),
        _ => Err(TagError::Invalid(
            "tag assignment value must be a JSON array".into(),
        )),
    }
}

fn encode_string_array(items: &[String]) -> String {
    let mut out = String::from("[");
    for (index, item) in items.iter().enumerate() {
        if index > 0 {
            out.push(',');
        }
        encode_json_string(item, &mut out);
    }
    out.push(']');
    out
}

fn encode_json_string(value: &str, out: &mut String) {
    out.push('"');
    for ch in value.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            other => out.push(other),
        }
    }
    out.push('"');
}

