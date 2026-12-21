//! Block-level realtime synchronisation model.
//!
//! A note's Markdown is split into top-level blocks (blank-line separated, but
//! never inside fenced code, Docmost `:::` callouts or `<details>` containers)
//! and GFM tables expose their cells as sub-units. Concurrent edits to
//! different blocks — or different cells of the same table — merge without a
//! whole-document conflict, and an edit to the same block falls back to a
//! three-way text merge instead of rolling the whole note back.
//!
//! This module is pure logic shared by the server and the desktop Rust
//! client; `apps/desktop/src/lib/features/sync/blockSync.ts` mirrors it for the
//! browser and the share page. All offsets/hashes use
//! [`text_fingerprint`](crate::text_patch::text_fingerprint).

use serde::{Deserialize, Serialize};

use crate::text_patch::text_fingerprint;

/* -------------------------------------------------------------------------- */
/* Document / block splitting                                                 */
/* -------------------------------------------------------------------------- */

/// One top-level block plus the exact separator that follows it (the
/// `"\n\n"`-style gap before the next block; empty for the last block).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BlockNode {
    pub text: String,
    pub gap_after: String,
}

/// A lossless view of Markdown as ordered blocks with exact separators, so
/// updating one block never reformats untouched parts of the document.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BlockDoc {
    pub prefix: String,
    pub nodes: Vec<BlockNode>,
    pub suffix: String,
}

impl BlockDoc {
    /// Parse Markdown into blocks. Blank lines separate blocks except inside
    /// fenced code, `:::` callouts and `<details>` containers.
    pub fn parse(text: &str) -> BlockDoc {
        let bytes = text.as_bytes();
        let mut starts: Vec<usize> = Vec::new();
        let mut ends: Vec<usize> = Vec::new();

        let mut fence: Option<(u8, usize)> = None;
        let mut callout_depth = 0usize;
        let mut details_depth = 0usize;
        let mut in_block = false;
        let mut block_start = 0usize;
        let mut block_end = 0usize;

        let mut pos = 0usize;
        while pos <= text.len() {
            if pos == text.len() {
                break;
            }
            let line_start = pos;
            let nl = bytes[pos..].iter().position(|&b| b == b'\n').map(|i| pos + i);
            let line_end = nl.unwrap_or(text.len());
            let next = nl.map(|i| i + 1).unwrap_or(text.len());
            // Safety: line boundaries are UTF-8 boundaries (ASCII '\n').
            let line = &text[line_start..line_end];
            let trimmed_start = line.trim_start_matches([' ', '\t']);
            let blank = line.trim_matches([' ', '\t', '\r']).is_empty();

            let mut protected = false;
            if let Some((ch, len)) = fence {
                protected = true;
                if trimmed_start.starts_with(ch as char) {
                    let run = trimmed_start
                        .bytes()
                        .take_while(|&b| b == ch)
                        .count();
                    if run >= len && trimmed_start[run..].trim().is_empty() {
                        fence = None;
                    }
                }
            } else {
                if callout_depth > 0 || details_depth > 0 {
                    protected = true;
                }
                // Fences may open inside containers or at the top level.
                if let Some((ch, run)) = fence_open(trimmed_start) {
                    fence = Some((ch, run));
                    protected = true;
                } else {
                    update_containers(trimmed_start, &mut callout_depth, &mut details_depth);
                    if callout_depth > 0 || details_depth > 0 {
                        protected = true;
                    }
                }
            }

            if blank && !protected {
                if in_block {
                    starts.push(block_start);
                    ends.push(block_end);
                    in_block = false;
                }
            } else {
                if !in_block {
                    in_block = true;
                    block_start = line_start;
                }
                block_end = line_end;
            }
            pos = next;
            if nl.is_none() {
                break;
            }
        }
        if in_block {
            starts.push(block_start);
            ends.push(block_end);
        }

        if starts.is_empty() {
            return BlockDoc {
                prefix: text.to_string(),
                nodes: Vec::new(),
                suffix: String::new(),
            };
        }
        let prefix_end = starts[0];
        let suffix_start = *ends.last().unwrap();
        let mut nodes = Vec::with_capacity(starts.len());
        for i in 0..starts.len() {
            let text_part = text[starts[i]..ends[i]].to_string();
            let gap_after = if i + 1 < starts.len() {
                text[ends[i]..starts[i + 1]].to_string()
            } else {
                String::new()
            };
            nodes.push(BlockNode {
                text: text_part,
                gap_after,
            });
        }
        BlockDoc {
            prefix: text[..prefix_end].to_string(),
            nodes,
            suffix: text[suffix_start..].to_string(),
        }
    }

    /// Render back to Markdown, preserving untouched separators.
    pub fn render(&self) -> String {
        if self.nodes.is_empty() {
            return String::new();
        }
        let mut out = String::new();
        out.push_str(&self.prefix);
        out.push_str(&self.nodes[0].text);
        for i in 0..self.nodes.len() - 1 {
            let gap = if self.nodes[i].gap_after.is_empty() {
                "\n\n"
            } else {
                &self.nodes[i].gap_after
            };
            out.push_str(gap);
            out.push_str(&self.nodes[i + 1].text);
        }
        out.push_str(&self.suffix);
        out
    }

    pub fn texts(&self) -> Vec<String> {
        self.nodes.iter().map(|n| n.text.clone()).collect()
    }

    pub fn hashes(&self) -> Vec<String> {
        self.nodes
            .iter()
            .map(|n| text_fingerprint(&n.text))
            .collect()
    }

    /// Insert a block at `pos` (0..=nodes.len()) with a conventional separator.
    pub fn insert_block(&mut self, pos: usize, text: String) {
        let pos = pos.min(self.nodes.len());
        let node = BlockNode {
            text,
            gap_after: String::new(),
        };
        if pos == self.nodes.len() {
            if let Some(prev) = self.nodes.last_mut() {
                if prev.gap_after.is_empty() {
                    prev.gap_after = "\n\n".to_string();
                }
            }
            self.nodes.push(node);
        } else if pos == 0 {
            let mut node = node;
            node.gap_after = "\n\n".to_string();
            self.nodes.insert(0, node);
        } else {
            let old_gap = self.nodes[pos - 1].gap_after.clone();
            self.nodes[pos - 1].gap_after = "\n\n".to_string();
            let mut node = node;
            node.gap_after = if old_gap.is_empty() {
                "\n\n".to_string()
            } else {
                old_gap
            };
            self.nodes.insert(pos, node);
        }
    }

    /// Remove the block at `index`, stitching its neighbours together.
    pub fn remove_block(&mut self, index: usize) -> Option<String> {
        if index >= self.nodes.len() {
            return None;
        }
        let removed = self.nodes.remove(index);
        if index > 0 {
            let has_next = index < self.nodes.len();
            let next_gap = if has_next {
                // Keep the removed block's following gap (usually "\n\n").
                if removed.gap_after.is_empty() {
                    "\n\n".to_string()
                } else {
                    removed.gap_after
                }
            } else {
                String::new()
            };
            self.nodes[index - 1].gap_after = next_gap;
        }
        Some(removed.text)
    }
}

fn fence_open(trimmed_start: &str) -> Option<(u8, usize)> {
    let first = *trimmed_start.as_bytes().first()?;
    if first != b'`' && first != b'~' {
        return None;
    }
    let run = trimmed_start.bytes().take_while(|&b| b == first).count();
    if run < 3 {
        return None;
    }
    // A backtick info string may not contain a backtick.
    if first == b'`' && trimmed_start[run..].contains('`') {
        return None;
    }
    Some((first, run))
}

fn update_containers(line: &str, callout_depth: &mut usize, details_depth: &mut usize) {
    let trimmed = line.trim();
    if trimmed.starts_with(":::") {
        let rest = &trimmed[3..];
        if rest.trim().is_empty() {
            *callout_depth = callout_depth.saturating_sub(1);
        } else if rest.contains(":::") {
            // Single-line callout: `:::info 信息 :::` — balanced, no depth change.
        } else {
            *callout_depth += 1;
        }
    }
    let lower = trimmed.to_ascii_lowercase();
    let opens = count_token(&lower, "<details");
    let closes = count_token(&lower, "</details");
    if opens > 0 || closes > 0 {
        *details_depth = details_depth.saturating_add(opens).saturating_sub(closes);
    }
}

fn count_token(lower: &str, token: &str) -> usize {
    let mut count = 0usize;
    let mut from = 0usize;
    while let Some(found) = lower[from..].find(token) {
        let at = from + found;
        let after = at + token.len();
        let next_ok = lower[after..]
            .chars()
            .next()
            .map(|c| c == '>' || c == '/' || c.is_whitespace())
            .unwrap_or(true);
        if next_ok {
            count += 1;
        }
        from = after;
    }
    count
}

/* -------------------------------------------------------------------------- */
/* Tables                                                                     */
/* -------------------------------------------------------------------------- */

/// Parsed GFM table block (header + delimiter + body rows + trailing sidecar).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TableBlock {
    pub header: Vec<String>,
    pub delimiter: Vec<String>,
    pub rows: Vec<Vec<String>>,
    /// Lines after the table rows (for example a `<!-- znotes-table … -->`
    /// sidecar), including the leading newline.
    pub tail: String,
}

impl TableBlock {
    pub fn row_count(&self) -> usize {
        self.rows.len() + 1
    }

    pub fn col_count(&self) -> usize {
        self.header.len()
    }

    pub fn cell(&self, row: usize, col: usize) -> Option<&str> {
        if row == 0 {
            self.header.get(col).map(String::as_str)
        } else {
            self.rows
                .get(row - 1)
                .and_then(|r| r.get(col))
                .map(String::as_str)
        }
    }

    pub fn set_cell(&mut self, row: usize, col: usize, content: &str) -> bool {
        let value = escape_cell_pipes(content.trim());
        if row == 0 {
            match self.header.get_mut(col) {
                Some(cell) => {
                    *cell = value;
                    true
                }
                None => false,
            }
        } else {
            match self.rows.get_mut(row - 1).and_then(|r| r.get_mut(col)) {
                Some(cell) => {
                    *cell = value;
                    true
                }
                None => false,
            }
        }
    }

    pub fn render(&self) -> String {
        let mut out = String::new();
        out.push_str(&format_row(&self.header));
        out.push('\n');
        out.push_str(&format_row(&self.delimiter));
        for row in &self.rows {
            out.push('\n');
            out.push_str(&format_row(row));
        }
        out.push_str(&self.tail);
        out
    }
}

fn format_row(cells: &[String]) -> String {
    let mut out = String::from("|");
    for cell in cells {
        out.push(' ');
        out.push_str(cell.trim());
        out.push_str(" |");
    }
    out
}

/// Split a GFM table row into trimmed cell strings (unescaped `\|` stays
/// inside the cell).
pub fn split_table_row(line: &str) -> Vec<String> {
    let mut body = line.trim();
    if let Some(rest) = body.strip_prefix('|') {
        body = rest;
    }
    // Drop a trailing unescaped pipe.
    if body.ends_with('|') {
        let mut backslashes = 0usize;
        let bytes = body.as_bytes();
        let mut i = bytes.len().saturating_sub(1);
        while i > 0 && bytes[i - 1] == b'\\' {
            backslashes += 1;
            i -= 1;
        }
        if backslashes % 2 == 0 {
            body = &body[..body.len() - 1];
        }
    }
    let mut cells = Vec::new();
    let mut current = String::new();
    let mut chars = body.chars().peekable();
    while let Some(ch) = chars.next() {
        if ch == '\\' {
            if let Some(&next) = chars.peek() {
                if next == '|' {
                    current.push('\\');
                    current.push(chars.next().unwrap());
                    continue;
                }
            }
            current.push(ch);
        } else if ch == '|' {
            cells.push(current.trim().to_string());
            current.clear();
        } else {
            current.push(ch);
        }
    }
    cells.push(current.trim().to_string());
    cells
}

fn is_delimiter_cell(cell: &str) -> bool {
    let trimmed = cell.trim();
    if trimmed.is_empty() {
        return false;
    }
    let inner = trimmed
        .strip_prefix(':')
        .unwrap_or(trimmed)
        .strip_suffix(':')
        .unwrap_or_else(|| trimmed.strip_prefix(':').unwrap_or(trimmed));
    !inner.is_empty() && inner.chars().all(|c| c == '-')
}

/// Parse a block as a GFM table, or return `None` when it is not one.
pub fn parse_table_block(block: &str) -> Option<TableBlock> {
    let lines: Vec<&str> = block.split('\n').map(|l| l.strip_suffix('\r').unwrap_or(l)).collect();
    if lines.len() < 2 {
        return None;
    }
    let mut table_lines = 0usize;
    for line in &lines {
        let trimmed = line.trim();
        if trimmed.contains('|') && !trimmed.starts_with("<!--") {
            table_lines += 1;
        } else {
            break;
        }
    }
    if table_lines < 2 {
        return None;
    }
    let header = split_table_row(lines[0]);
    let delimiter = split_table_row(lines[1]);
    if header.is_empty() || delimiter.len() != header.len() {
        return None;
    }
    if !delimiter.iter().all(|cell| is_delimiter_cell(cell)) {
        return None;
    }
    let mut rows = Vec::new();
    for line in &lines[2..table_lines] {
        let row = split_table_row(line);
        if row.len() != header.len() {
            return None;
        }
        rows.push(row);
    }
    let tail = if table_lines < lines.len() {
        format!("\n{}", lines[table_lines..].join("\n"))
    } else {
        String::new()
    };
    Some(TableBlock {
        header,
        delimiter,
        rows,
        tail,
    })
}

/// Replace one table cell in a block. `row` 0 is the header row; body rows
/// start at 1.
pub fn update_table_cell(block: &str, row: usize, col: usize, content: &str) -> Option<String> {
    let mut table = parse_table_block(block)?;
    if !table.set_cell(row, col, content) {
        return None;
    }
    Some(table.render())
}

/// Escape unescaped `|` inside a cell so the row stays a valid GFM row.
pub fn escape_cell_pipes(content: &str) -> String {
    let mut out = String::with_capacity(content.len());
    let mut prev_escape = false;
    for ch in content.chars() {
        if ch == '|' && !prev_escape {
            out.push('\\');
        }
        out.push(ch);
        prev_escape = ch == '\\' && !prev_escape;
    }
    out
}

/// Hash of a trimmed table cell's content.
pub fn cell_hash(content: &str) -> String {
    text_fingerprint(content.trim())
}

/* -------------------------------------------------------------------------- */
/* Operations                                                                 */
/* -------------------------------------------------------------------------- */

/// One block-level edit. Offsets are indices in the *current* block list;
/// hashes identify the base content the sender edited from.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
pub enum BlockOp {
    Update {
        base_hash: String,
        content: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        hint: Option<usize>,
    },
    UpdateCell {
        base_hash: String,
        row: usize,
        col: usize,
        base_cell_hash: String,
        content: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        hint: Option<usize>,
    },
    Insert {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        after_hash: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        before_hash: Option<String>,
        content: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        hint: Option<usize>,
    },
    Delete {
        base_hash: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        hint: Option<usize>,
    },
    Move {
        base_hash: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        after_hash: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        before_hash: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        hint: Option<usize>,
    },
}

/// Result of applying one op on the server (or on a peer's baseline).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum BlockOpResult {
    Ok {
        index: usize,
        hash: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        row: Option<usize>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        col: Option<usize>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        cell_hash: Option<String>,
    },
    Conflict {
        index: usize,
        hash: String,
        content: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        row: Option<usize>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        col: Option<usize>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        cell_hash: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        cell_content: Option<String>,
    },
    Missing {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        index: Option<usize>,
    },
}

/// Find the block matching `hash`, preferring `hint` when duplicate blocks
/// share the same content hash.
pub fn find_block_index(blocks: &[String], hash: &str, hint: Option<usize>) -> Option<usize> {
    if hash.is_empty() {
        return None;
    }
    if let Some(h) = hint {
        if h < blocks.len() && text_fingerprint(&blocks[h]) == hash {
            return Some(h);
        }
    }
    let mut first = None;
    for (i, block) in blocks.iter().enumerate() {
        if text_fingerprint(block) == hash {
            if hint.map_or(false, |h| i >= h) {
                return Some(i);
            }
            if first.is_none() {
                first = Some(i);
            }
        }
    }
    first
}

/// Locate a table block for a cell op: exact block hash first, then the hint
/// position (when it still is a table of the same shape), then a scan for a
/// table with the same shape whose target cell still has `base_cell_hash`.
pub fn find_table_index(
    blocks: &[String],
    base_hash: &str,
    hint: Option<usize>,
    row: usize,
    col: usize,
    base_cell_hash: &str,
) -> Option<usize> {
    if let Some(i) = find_block_index(blocks, base_hash, hint) {
        if parse_table_block(&blocks[i]).is_some() {
            return Some(i);
        }
    }
    let matches_shape = |block: &String| -> Option<TableBlock> {
        let table = parse_table_block(block)?;
        if table.cell(row, col).is_some() {
            Some(table)
        } else {
            None
        }
    };
    if let Some(h) = hint {
        if h < blocks.len() {
            if let Some(table) = matches_shape(&blocks[h]) {
                let _ = table;
                // Prefer a block whose target cell still matches the base.
                if let Some(cell) = parse_table_block(&blocks[h]).and_then(|t| t.cell(row, col).map(str::to_string)) {
                    if cell_hash(&cell) == base_cell_hash {
                        return Some(h);
                    }
                }
            }
        }
    }
    for (i, block) in blocks.iter().enumerate() {
        if let Some(table) = parse_table_block(block) {
            if let Some(cell) = table.cell(row, col) {
                if cell_hash(cell) == base_cell_hash {
                    return Some(i);
                }
            }
        }
    }
    // Last resort: a table of the same shape at the hint, even if the cell
    // changed (the caller reports a cell-level conflict).
    if let Some(h) = hint {
        if h < blocks.len() && matches_shape(&blocks[h]).is_some() {
            return Some(h);
        }
    }
    None
}

/// Apply a list of ops to a block document (server-authoritative). Returns one
/// result per op; ops that conflict leave the document untouched and report the
/// current block/cell so the sender can merge.
pub fn apply_block_ops(doc: &mut BlockDoc, ops: &[BlockOp]) -> Vec<BlockOpResult> {
    let mut results = Vec::with_capacity(ops.len());
    for op in ops {
        let result = apply_one_op(doc, op);
        results.push(result);
    }
    results
}

fn apply_one_op(doc: &mut BlockDoc, op: &BlockOp) -> BlockOpResult {
    let blocks = doc.texts();
    match op {
        BlockOp::Update {
            base_hash,
            content,
            hint,
        } => match find_block_index(&blocks, base_hash, *hint) {
            Some(index) => {
                doc.nodes[index].text = content.clone();
                BlockOpResult::Ok {
                    index,
                    hash: text_fingerprint(content),
                    row: None,
                    col: None,
                    cell_hash: None,
                }
            }
            None => match hint.filter(|h| *h <= doc.nodes.len()) {
                Some(index) if index < doc.nodes.len() => BlockOpResult::Conflict {
                    index,
                    hash: text_fingerprint(&doc.nodes[index].text),
                    content: doc.nodes[index].text.clone(),
                    row: None,
                    col: None,
                    cell_hash: None,
                    cell_content: None,
                },
                _ => BlockOpResult::Missing { index: *hint },
            },
        },
        BlockOp::UpdateCell {
            base_hash,
            row,
            col,
            base_cell_hash,
            content,
            hint,
        } => {
            let Some(index) = find_table_index(&blocks, base_hash, *hint, *row, *col, base_cell_hash)
            else {
                return BlockOpResult::Missing { index: *hint };
            };
            let block = &blocks[index];
            let Some(table) = parse_table_block(block) else {
                return BlockOpResult::Conflict {
                    index,
                    hash: text_fingerprint(block),
                    content: block.clone(),
                    row: Some(*row),
                    col: Some(*col),
                    cell_hash: None,
                    cell_content: None,
                };
            };
            let Some(cell) = table.cell(*row, *col) else {
                return BlockOpResult::Conflict {
                    index,
                    hash: text_fingerprint(block),
                    content: block.clone(),
                    row: Some(*row),
                    col: Some(*col),
                    cell_hash: None,
                    cell_content: None,
                };
            };
            if cell_hash(cell) != *base_cell_hash {
                return BlockOpResult::Conflict {
                    index,
                    hash: text_fingerprint(block),
                    content: block.clone(),
                    row: Some(*row),
                    col: Some(*col),
                    cell_hash: Some(cell_hash(cell)),
                    cell_content: Some(cell.trim().to_string()),
                };
            }
            let updated = update_table_cell(block, *row, *col, content);
            match updated {
                Some(new_block) => {
                    let new_hash = text_fingerprint(&new_block);
                    let new_cell_hash = cell_hash(content);
                    doc.nodes[index].text = new_block;
                    BlockOpResult::Ok {
                        index,
                        hash: new_hash,
                        row: Some(*row),
                        col: Some(*col),
                        cell_hash: Some(new_cell_hash),
                    }
                }
                None => BlockOpResult::Conflict {
                    index,
                    hash: text_fingerprint(block),
                    content: block.clone(),
                    row: Some(*row),
                    col: Some(*col),
                    cell_hash: Some(cell_hash(cell)),
                    cell_content: Some(cell.trim().to_string()),
                },
            }
        }
        BlockOp::Insert {
            after_hash,
            before_hash,
            content,
            hint,
        } => {
            let pos = insertion_index(&blocks, after_hash.as_deref(), before_hash.as_deref(), *hint);
            doc.insert_block(pos, content.clone());
            BlockOpResult::Ok {
                index: pos,
                hash: text_fingerprint(content),
                row: None,
                col: None,
                cell_hash: None,
            }
        }
        BlockOp::Delete { base_hash, hint } => match find_block_index(&blocks, base_hash, *hint) {
            Some(index) => {
                doc.remove_block(index);
                BlockOpResult::Ok {
                    index,
                    hash: String::new(),
                    row: None,
                    col: None,
                    cell_hash: None,
                }
            }
            None => match hint.filter(|h| *h < doc.nodes.len()) {
                Some(index) => BlockOpResult::Conflict {
                    index,
                    hash: text_fingerprint(&doc.nodes[index].text),
                    content: doc.nodes[index].text.clone(),
                    row: None,
                    col: None,
                    cell_hash: None,
                    cell_content: None,
                },
                None => BlockOpResult::Missing { index: *hint },
            },
        },
        BlockOp::Move {
            base_hash,
            after_hash,
            before_hash,
            hint,
        } => match find_block_index(&blocks, base_hash, *hint) {
            Some(index) => {
                let text = doc.remove_block(index).unwrap_or_default();
                let remaining = doc.texts();
                let pos = insertion_index(
                    &remaining,
                    after_hash.as_deref(),
                    before_hash.as_deref(),
                    None,
                );
                doc.insert_block(pos, text.clone());
                BlockOpResult::Ok {
                    index: pos,
                    hash: text_fingerprint(&text),
                    row: None,
                    col: None,
                    cell_hash: None,
                }
            }
            None => match hint.filter(|h| *h < doc.nodes.len()) {
                Some(index) => BlockOpResult::Conflict {
                    index,
                    hash: text_fingerprint(&doc.nodes[index].text),
                    content: doc.nodes[index].text.clone(),
                    row: None,
                    col: None,
                    cell_hash: None,
                    cell_content: None,
                },
                None => BlockOpResult::Missing { index: *hint },
            },
        },
    }
}

fn insertion_index(
    blocks: &[String],
    after_hash: Option<&str>,
    before_hash: Option<&str>,
    hint: Option<usize>,
) -> usize {
    if let Some(hash) = after_hash {
        if let Some(i) = find_block_index(blocks, hash, None) {
            return i + 1;
        }
    }
    if let Some(hash) = before_hash {
        if let Some(i) = find_block_index(blocks, hash, None) {
            return i;
        }
    }
    match hint {
        Some(h) => h.min(blocks.len()),
        None => blocks.len(),
    }
}

/* -------------------------------------------------------------------------- */
/* Client diff / remote apply                                                 */
/* -------------------------------------------------------------------------- */

/// LCS match pairs on block hashes (returns `None` when the DP table is too
/// large; callers then treat the middle as one replacement).
fn lcs_matches(a: &[String], b: &[String]) -> Option<Vec<(usize, usize)>> {
    let n = a.len();
    let m = b.len();
    if n == 0 || m == 0 {
        return Some(Vec::new());
    }
    if n.saturating_mul(m) > 4_000_000 {
        return None;
    }
    let w = m + 1;
    let mut dp = vec![0u32; (n + 1) * w];
    for i in (0..n).rev() {
        for j in (0..m).rev() {
            dp[i * w + j] = if a[i] == b[j] {
                dp[(i + 1) * w + j + 1] + 1
            } else {
                dp[(i + 1) * w + j].max(dp[i * w + j + 1])
            };
        }
    }
    let mut out = Vec::new();
    let mut i = 0usize;
    let mut j = 0usize;
    while i < n && j < m {
        if a[i] == b[j] {
            out.push((i, j));
            i += 1;
            j += 1;
        } else if dp[(i + 1) * w + j] >= dp[i * w + j + 1] {
            i += 1;
        } else {
            j += 1;
        }
    }
    Some(out)
}

/// Build the ops turning `baseline` block texts into `local` block texts.
/// Unchanged blocks are skipped; table edits become per-cell ops; structural
/// changes become delete/insert ops anchored on surviving neighbours.
pub fn diff_blocks(baseline: &[String], local: &[String]) -> Vec<BlockOp> {
    let base_hashes: Vec<String> = baseline.iter().map(|b| text_fingerprint(b)).collect();
    let local_hashes: Vec<String> = local.iter().map(|b| text_fingerprint(b)).collect();
    let matches = lcs_matches(&base_hashes, &local_hashes).unwrap_or_default();
    let mut ops = Vec::new();
    let mut bi = 0usize;
    let mut li = 0usize;
    // Hash of the last local block that exists on the server (matched or
    // inserted), used as the `after_hash` anchor for insertions.
    let mut anchor_after: Option<String> = None;

    let flush_segment = |ops: &mut Vec<BlockOp>,
                             b_from: usize,
                             b_to: usize,
                             l_from: usize,
                             l_to: usize,
                             anchor_after: &mut Option<String>,
                             next_match_hash: Option<&str>| {
        let b_len = b_to - b_from;
        let l_len = l_to - l_from;
        if b_len == 0 && l_len == 0 {
            return;
        }
        if b_len == l_len {
            for k in 0..b_len {
                let base_block = &baseline[b_from + k];
                let local_block = &local[l_from + k];
                if base_hashes[b_from + k] == local_hashes[l_from + k] {
                    *anchor_after = Some(local_hashes[l_from + k].clone());
                    continue;
                }
                let base_hash = base_hashes[b_from + k].clone();
                let mut cell_ops = None;
                if let (Some(base_table), Some(local_table)) = (
                    parse_table_block(base_block),
                    parse_table_block(local_block),
                ) {
                    if base_table.header.len() == local_table.header.len()
                        && base_table.rows.len() == local_table.rows.len()
                        && base_table.delimiter == local_table.delimiter
                        && base_table.tail == local_table.tail
                    {
                        let mut changes = Vec::new();
                        for row in 0..base_table.row_count() {
                            for col in 0..base_table.col_count() {
                                let bcell = base_table.cell(row, col).unwrap_or("");
                                let lcell = local_table.cell(row, col).unwrap_or("");
                                if bcell.trim() != lcell.trim() {
                                    changes.push(BlockOp::UpdateCell {
                                        base_hash: base_hash.clone(),
                                        row,
                                        col,
                                        base_cell_hash: cell_hash(bcell),
                                        content: lcell.trim().to_string(),
                                        hint: Some(b_from + k),
                                    });
                                }
                            }
                        }
                        if !changes.is_empty() {
                            cell_ops = Some(changes);
                        }
                    }
                }
                if let Some(changes) = cell_ops {
                    ops.extend(changes);
                } else {
                    ops.push(BlockOp::Update {
                        base_hash,
                        content: local_block.clone(),
                        hint: Some(b_from + k),
                    });
                }
                *anchor_after = Some(local_hashes[l_from + k].clone());
            }
            return;
        }
        // Different lengths: delete the baseline segment, then insert the
        // local segment anchored after the previous surviving block (or before
        // the next matched block when replacing at the very start).
        for k in 0..b_len {
            ops.push(BlockOp::Delete {
                base_hash: base_hashes[b_from + k].clone(),
                hint: Some(b_from + k),
            });
        }
        for k in 0..l_len {
            let content = local[l_from + k].clone();
            let hash = local_hashes[l_from + k].clone();
            if anchor_after.is_some() {
                ops.push(BlockOp::Insert {
                    after_hash: anchor_after.clone(),
                    before_hash: None,
                    content,
                    hint: None,
                });
            } else {
                ops.push(BlockOp::Insert {
                    after_hash: None,
                    before_hash: next_match_hash.map(str::to_string),
                    content,
                    hint: Some(0),
                });
            }
            *anchor_after = Some(hash);
        }
    };

    for &(match_b, match_l) in &matches {
        let next_match_hash = Some(local_hashes[match_l].as_str());
        flush_segment(
            &mut ops,
            bi,
            match_b,
            li,
            match_l,
            &mut anchor_after,
            next_match_hash,
        );
        anchor_after = Some(local_hashes[match_l].clone());
        bi = match_b + 1;
        li = match_l + 1;
    }
    flush_segment(
        &mut ops,
        bi,
        baseline.len(),
        li,
        local.len(),
        &mut anchor_after,
        None,
    );
    ops
}

/// Outcome of applying remote block ops to a client's local document and
/// server baseline.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct RemoteApplyOutcome {
    /// The local document changed (the caller must re-render the editor).
    pub local_changed: bool,
    /// At least one op could not be located against our baseline (missed
    /// frame); the caller should request a block-state resync.
    pub need_resync: bool,
    /// Number of same-block/same-cell conflicts that required a merge.
    pub conflicts: usize,
}

/// Apply remote block ops to the local document and update the baseline.
///
/// Different blocks/cells are applied directly. When the local document also
/// changed the target block/cell, a three-way merge preserves both sides;
/// unresolvable overlaps keep the local text and count as a conflict.
pub fn apply_remote_ops(
    local_doc: &mut BlockDoc,
    baseline: &mut Vec<String>,
    ops: &[BlockOp],
) -> RemoteApplyOutcome {
    let mut outcome = RemoteApplyOutcome::default();
    for op in ops {
        match op {
            BlockOp::Update {
                base_hash,
                content,
                hint,
            } => {
                let base_content = baseline
                    .iter()
                    .find(|b| &text_fingerprint(b) == base_hash)
                    .cloned();
                let Some(base_index) = find_block_index(baseline, base_hash, *hint) else {
                    // Our baseline lacks the op's base (stale/out-of-order or
                    // missed frame). Never overwrite the local block with it:
                    // if it is already applied we can ignore it, otherwise
                    // request a block-state resync.
                    let local_texts = local_doc.texts();
                    let already = local_texts.iter().any(|t| t == content)
                        || baseline.iter().any(|t| t == content)
                        || hint.and_then(|h| local_texts.get(h)).is_some_and(|t| t == content);
                    if !already {
                        outcome.need_resync = true;
                    }
                    continue;
                };
                let base_content = base_content.unwrap_or_default();
                baseline[base_index] = content.clone();
                let local_texts = local_doc.texts();
                let local_index = find_block_index(&local_texts, base_hash, *hint)
                    .or_else(|| hint.filter(|h| *h < local_doc.nodes.len()))
                    .or_else(|| {
                        if base_index < local_doc.nodes.len() {
                            Some(base_index)
                        } else {
                            None
                        }
                    });
                if let Some(index) = local_index {
                    let local_block = local_doc.nodes[index].text.clone();
                    if local_block == *content {
                        // already there
                    } else if local_block == base_content {
                        // local unchanged in this block → take remote
                        local_doc.nodes[index].text = content.clone();
                        outcome.local_changed = true;
                    } else {
                        let (merged, conflict) =
                            merge_block_text(&base_content, &local_block, content);
                        if conflict {
                            outcome.conflicts += 1;
                        }
                        if merged != local_block {
                            local_doc.nodes[index].text = merged;
                            outcome.local_changed = true;
                        }
                    }
                } else {
                    outcome.need_resync = true;
                }
            }
            BlockOp::UpdateCell {
                base_hash,
                row,
                col,
                base_cell_hash,
                content,
                hint,
            } => {
                let base_block = baseline
                    .iter()
                    .find(|b| &text_fingerprint(b) == base_hash)
                    .cloned();
                let base_cell = base_block
                    .as_ref()
                    .and_then(|b| parse_table_block(b))
                    .and_then(|t| t.cell(*row, *col).map(|c| c.trim().to_string()));
                // Update baseline table block. If the baseline no longer holds
                // the op's base table, ignore it when the cell already has the
                // new value; otherwise resync (never guess over local edits).
                let base_blocks = baseline.clone();
                if let Some(bi) =
                    find_table_index(&base_blocks, base_hash, *hint, *row, *col, base_cell_hash)
                {
                    if let Some(new_block) = update_table_cell(&base_blocks[bi], *row, *col, content) {
                        baseline[bi] = new_block;
                    } else {
                        outcome.need_resync = true;
                        continue;
                    }
                } else {
                    let already = base_blocks
                        .iter()
                        .any(|b| {
                            parse_table_block(b)
                                .and_then(|t| t.cell(*row, *col).map(|c| cell_hash(c) == cell_hash(content)))
                                .unwrap_or(false)
                        });
                    if !already {
                        outcome.need_resync = true;
                    }
                    continue;
                }
                // Update local table block (merge the cell if locally edited).
                let local_texts = local_doc.texts();
                let local_index = find_table_index(
                    &local_texts,
                    base_hash,
                    *hint,
                    *row,
                    *col,
                    base_cell_hash,
                );
                if let Some(index) = local_index {
                    let block = local_doc.nodes[index].text.clone();
                    let Some(table) = parse_table_block(&block) else {
                        outcome.need_resync = true;
                        continue;
                    };
                    let Some(local_cell) = table.cell(*row, *col).map(|c| c.trim().to_string()) else {
                        outcome.need_resync = true;
                        continue;
                    };
                    if local_cell == content.trim() {
                        // already applied
                    } else if cell_hash(&local_cell) == *base_cell_hash {
                        if let Some(new_block) = update_table_cell(&block, *row, *col, content) {
                            local_doc.nodes[index].text = new_block;
                            outcome.local_changed = true;
                        }
                    } else {
                        let base = base_cell.clone().unwrap_or_default();
                        let (merged, conflict) = merge_block_text(&base, &local_cell, content);
                        if conflict {
                            outcome.conflicts += 1;
                        }
                        if merged != local_cell {
                            if let Some(new_block) = update_table_cell(&block, *row, *col, &merged) {
                                local_doc.nodes[index].text = new_block;
                                outcome.local_changed = true;
                            }
                        }
                    }
                } else if !outcome.need_resync {
                    outcome.need_resync = true;
                }
            }
            BlockOp::Insert {
                after_hash,
                before_hash,
                content,
                hint,
            } => {
                let local_texts = local_doc.texts();
                let pos_local = insertion_index(
                    &local_texts,
                    after_hash.as_deref(),
                    before_hash.as_deref(),
                    *hint,
                );
                local_doc.insert_block(pos_local, content.clone());
                outcome.local_changed = true;
                let pos_base = insertion_index(
                    baseline,
                    after_hash.as_deref(),
                    before_hash.as_deref(),
                    *hint,
                );
                baseline.insert(pos_base, content.clone());
            }
            BlockOp::Delete { base_hash, hint } => {
                let local_texts = local_doc.texts();
                if let Some(index) = find_block_index(&local_texts, base_hash, *hint) {
                    local_doc.remove_block(index);
                    outcome.local_changed = true;
                } else if let Some(h) = hint.filter(|h| *h < local_texts.len()) {
                    // Local block differs from the deleted base: keep the
                    // local edit (it will be re-sent as an insertion).
                    let _ = h;
                }
                if let Some(bi) = find_block_index(baseline, base_hash, *hint) {
                    baseline.remove(bi);
                } else if let Some(h) = hint.filter(|h| *h < baseline.len()) {
                    // Baseline drifted; let a resync sort it out.
                    let _ = h;
                    outcome.need_resync = true;
                } else {
                    outcome.need_resync = true;
                }
            }
            BlockOp::Move {
                base_hash,
                after_hash,
                before_hash,
                hint,
            } => {
                let local_texts = local_doc.texts();
                if let Some(index) = find_block_index(&local_texts, base_hash, *hint) {
                    let text = local_doc.remove_block(index).unwrap_or_default();
                    let remaining = local_doc.texts();
                    let pos = insertion_index(
                        &remaining,
                        after_hash.as_deref(),
                        before_hash.as_deref(),
                        None,
                    );
                    local_doc.insert_block(pos, text);
                    outcome.local_changed = true;
                } else {
                    outcome.need_resync = true;
                }
                if let Some(bi) = find_block_index(baseline, base_hash, *hint) {
                    let text = baseline.remove(bi);
                    let pos = insertion_index(
                        baseline,
                        after_hash.as_deref(),
                        before_hash.as_deref(),
                        None,
                    );
                    baseline.insert(pos, text);
                } else {
                    outcome.need_resync = true;
                }
            }
        }
    }
    outcome
}

/// Apply the server's per-op acknowledgement results to a client's local
/// document and baseline. Ok results advance the baseline; Conflict results
/// three-way-merge the local block/cell with the server's current value;
/// Missing marks the baseline for a resync.
pub fn apply_ack_results(
    local_doc: &mut BlockDoc,
    baseline: &mut Vec<String>,
    ops: &[BlockOp],
    results: &[BlockOpResult],
) -> RemoteApplyOutcome {
    let mut outcome = RemoteApplyOutcome::default();
    for (op, result) in ops.iter().zip(results.iter()) {
        match result {
            BlockOpResult::Missing { .. } => outcome.need_resync = true,
            BlockOpResult::Ok { index, .. } => {
                if !apply_ok_op_to_baseline(baseline, op, *index) {
                    outcome.need_resync = true;
                }
            }
            BlockOpResult::Conflict {
                index,
                content,
                cell_content,
                ..
            } => {
                outcome.conflicts += 1;
                match op {
                    BlockOp::Update { base_hash, hint, .. } => {
                        let base_content = baseline
                            .iter()
                            .find(|b| text_fingerprint(b) == *base_hash)
                            .cloned();
                        let bi = find_block_index(baseline, base_hash, *hint)
                            .or_else(|| if *index < baseline.len() { Some(*index) } else { None });
                        if let Some(bi) = bi {
                            baseline[bi] = content.clone();
                        } else {
                            outcome.need_resync = true;
                        }
                        let local_texts = local_doc.texts();
                        let li = find_block_index(&local_texts, base_hash, *hint)
                            .or_else(|| hint.filter(|h| *h < local_doc.nodes.len()))
                            .or_else(|| {
                                if *index < local_doc.nodes.len() {
                                    Some(*index)
                                } else {
                                    None
                                }
                            });
                        if let (Some(li), Some(base_content)) = (li, base_content) {
                            let local_block = local_doc.nodes[li].text.clone();
                            if local_block != *content {
                                if local_block == base_content {
                                    local_doc.nodes[li].text = content.clone();
                                    outcome.local_changed = true;
                                } else {
                                    let (merged, _conflict) =
                                        merge_block_text(&base_content, &local_block, content);
                                    if merged != local_block {
                                        local_doc.nodes[li].text = merged;
                                        outcome.local_changed = true;
                                    }
                                }
                            }
                        } else if li.is_none() {
                            outcome.need_resync = true;
                        }
                    }
                    BlockOp::UpdateCell {
                        base_hash,
                        row,
                        col,
                        base_cell_hash,
                        hint,
                        ..
                    } => {
                        let (row, col) = (*row, *col);
                        let base_block = baseline
                            .iter()
                            .find(|b| text_fingerprint(b) == *base_hash)
                            .cloned();
                        let base_cell = base_block
                            .as_ref()
                            .and_then(|b| parse_table_block(b))
                            .and_then(|t| t.cell(row, col).map(|c| c.trim().to_string()));
                        let bi = find_table_index(baseline, base_hash, *hint, row, col, base_cell_hash)
                            .or_else(|| if *index < baseline.len() { Some(*index) } else { None });
                        if let Some(bi) = bi {
                            baseline[bi] = content.clone();
                        } else {
                            outcome.need_resync = true;
                        }
                        let local_texts = local_doc.texts();
                        let li = find_table_index(&local_texts, base_hash, *hint, row, col, base_cell_hash)
                            .or_else(|| {
                                if *index < local_doc.nodes.len() {
                                    Some(*index)
                                } else {
                                    None
                                }
                            });
                        if let Some(li) = li {
                            let block = local_doc.nodes[li].text.clone();
                            if let Some(table) = parse_table_block(&block) {
                                if let Some(local_cell) = table.cell(row, col).map(|c| c.trim().to_string()) {
                                    let remote_cell = cell_content.clone().unwrap_or_default();
                                    if local_cell != remote_cell.trim() {
                                        let next_cell = match &base_cell {
                                            Some(base) if cell_hash(&local_cell) != cell_hash(base) => {
                                                merge_block_text(base, &local_cell, &remote_cell).0
                                            }
                                            _ => remote_cell.clone(),
                                        };
                                        if let Some(updated) =
                                            update_table_cell(&block, row, col, &next_cell)
                                        {
                                            local_doc.nodes[li].text = updated;
                                            outcome.local_changed = true;
                                        }
                                    }
                                }
                            }
                        } else {
                            outcome.need_resync = true;
                        }
                    }
                    BlockOp::Delete { base_hash, hint } => {
                        let bi = find_block_index(baseline, base_hash, *hint).or_else(|| {
                            if *index <= baseline.len() {
                                Some(*index)
                            } else {
                                None
                            }
                        });
                        match bi {
                            Some(bi) if bi < baseline.len() => baseline[bi] = content.clone(),
                            Some(bi) => baseline.insert(bi, content.clone()),
                            None => outcome.need_resync = true,
                        }
                    }
                    BlockOp::Move { base_hash, hint, .. } => {
                        if let Some(bi) = find_block_index(baseline, base_hash, *hint) {
                            let text = baseline.remove(bi);
                            let pos = if *index <= baseline.len() {
                                *index
                            } else {
                                baseline.len()
                            };
                            baseline.insert(pos, text);
                        } else {
                            outcome.need_resync = true;
                        }
                    }
                    BlockOp::Insert { .. } => {}
                }
            }
        }
    }
    outcome
}

fn apply_ok_op_to_baseline(baseline: &mut Vec<String>, op: &BlockOp, index: usize) -> bool {
    match op {
        BlockOp::Update { base_hash, content, hint } => {
            if let Some(i) = find_block_index(baseline, base_hash, *hint) {
                baseline[i] = content.clone();
                true
            } else if index < baseline.len() {
                baseline[index] = content.clone();
                true
            } else {
                false
            }
        }
        BlockOp::UpdateCell {
            base_hash,
            row,
            col,
            base_cell_hash,
            content,
            hint,
        } => {
            let target = find_table_index(baseline, base_hash, *hint, *row, *col, base_cell_hash)
                .or_else(|| if index < baseline.len() { Some(index) } else { None });
            match target.and_then(|i| update_table_cell(&baseline[i], *row, *col, content).map(|t| (i, t))) {
                Some((i, updated)) => {
                    baseline[i] = updated;
                    true
                }
                None => false,
            }
        }
        BlockOp::Insert { content, .. } => {
            let pos = index.min(baseline.len());
            baseline.insert(pos, content.clone());
            true
        }
        BlockOp::Delete { base_hash, hint } => {
            if let Some(i) = find_block_index(baseline, base_hash, *hint) {
                baseline.remove(i);
                true
            } else if index < baseline.len() {
                baseline.remove(index);
                true
            } else {
                false
            }
        }
        BlockOp::Move { base_hash, hint, .. } => {
            if let Some(i) = find_block_index(baseline, base_hash, *hint) {
                let text = baseline.remove(i);
                let pos = index.min(baseline.len());
                baseline.insert(pos, text);
                true
            } else {
                false
            }
        }
    }
}

/* -------------------------------------------------------------------------- */
/* Three-way block / cell merge                                               */
/* -------------------------------------------------------------------------- */

/// Merge one block's (or table cell's) local and remote text against the
/// common base. Returns the merged text and whether an overlapping edit had to
/// be resolved by keeping the local side.
pub fn merge_block_text(base: &str, local: &str, remote: &str) -> (String, bool) {
    if local == remote {
        return (local.to_string(), false);
    }
    if remote == base {
        return (local.to_string(), false);
    }
    if local == base {
        return (remote.to_string(), false);
    }
    if !base.contains('\n') && !local.contains('\n') && !remote.contains('\n') {
        return merge_single_line(base, local, remote);
    }
    let eol = if base.contains("\r\n") || local.contains("\r\n") || remote.contains("\r\n") {
        "\r\n"
    } else {
        "\n"
    };
    let split = |s: &str| -> Vec<String> {
        if s.is_empty() {
            Vec::new()
        } else {
            s.split('\n')
                .map(|line| line.strip_suffix('\r').unwrap_or(line).to_string())
                .collect()
        }
    };
    let base_lines = split(base);
    let local_lines = split(local);
    let remote_lines = split(remote);
    let local_hunks = diff_hunks(&base_lines, &local_lines);
    let remote_hunks = diff_hunks(&base_lines, &remote_lines);

    let mut conflict = false;
    let mut merged: Vec<String> = Vec::new();
    let mut cursor = 0usize;
    while cursor <= base_lines.len() {
        let l_inserts: Vec<&Hunk> = local_hunks
            .iter()
            .filter(|h| h.base_start == cursor && h.base_end == cursor)
            .collect();
        let r_inserts: Vec<&Hunk> = remote_hunks
            .iter()
            .filter(|h| h.base_start == cursor && h.base_end == cursor)
            .collect();
        for h in l_inserts {
            merged.extend(h.lines.iter().cloned());
        }
        for h in r_inserts {
            merged.extend(h.lines.iter().cloned());
        }
        if cursor == base_lines.len() {
            break;
        }
        let l_rep = local_hunks
            .iter()
            .find(|h| h.base_start <= cursor && cursor < h.base_end);
        let r_rep = remote_hunks
            .iter()
            .find(|h| h.base_start <= cursor && cursor < h.base_end);
        match (l_rep, r_rep) {
            (None, None) => {
                merged.push(base_lines[cursor].clone());
                cursor += 1;
            }
            (Some(h), None) => {
                if h.base_start == cursor {
                    merged.extend(h.lines.iter().cloned());
                }
                cursor = h.base_end.max(cursor + 1);
            }
            (None, Some(h)) => {
                if h.base_start == cursor {
                    merged.extend(h.lines.iter().cloned());
                }
                cursor = h.base_end.max(cursor + 1);
            }
            (Some(lh), Some(rh)) => {
                let same_range = lh.base_start == rh.base_start && lh.base_end == rh.base_end;
                let single_line = lh.base_end == lh.base_start + 1
                    && rh.base_end == rh.base_start + 1
                    && lh.lines.len() <= 1
                    && rh.lines.len() <= 1;
                if same_range && single_line {
                    let base_line = &base_lines[lh.base_start];
                    let local_line = lh.lines.first().cloned().unwrap_or_default();
                    let remote_line = rh.lines.first().cloned().unwrap_or_default();
                    let (line, line_conflict) = merge_single_line(base_line, &local_line, &remote_line);
                    if line_conflict {
                        conflict = true;
                    }
                    merged.push(line);
                    cursor = lh.base_end;
                } else if lh.base_start == cursor || rh.base_start == cursor {
                    // Overlapping multi-line edits: keep local, flag conflict.
                    conflict = true;
                    if lh.base_start == cursor {
                        merged.extend(lh.lines.iter().cloned());
                    }
                    let end = lh.base_end.max(rh.base_end);
                    cursor = end.max(cursor + 1);
                } else {
                    cursor += 1;
                }
            }
        }
    }
    (merged.join(eol), conflict)
}

#[derive(Debug, Clone)]
struct Hunk {
    base_start: usize,
    base_end: usize,
    lines: Vec<String>,
}

fn diff_hunks(base: &[String], side: &[String]) -> Vec<Hunk> {
    let n = base.len();
    let m = side.len();
    let mut prefix = 0usize;
    while prefix < n && prefix < m && base[prefix] == side[prefix] {
        prefix += 1;
    }
    let mut suffix = 0usize;
    while suffix < n - prefix
        && suffix < m - prefix
        && base[n - 1 - suffix] == side[m - 1 - suffix]
    {
        suffix += 1;
    }
    let base_mid = n - prefix - suffix;
    let side_mid = m - prefix - suffix;
    if base_mid == 0 && side_mid == 0 {
        return Vec::new();
    }
    if base_mid == 0 || side_mid == 0 || base_mid.saturating_mul(side_mid) > 4_000_000 {
        return vec![Hunk {
            base_start: prefix,
            base_end: prefix + base_mid,
            lines: side[prefix..prefix + side_mid].to_vec(),
        }];
    }
    let a = &base[prefix..n - suffix];
    let b = &side[prefix..m - suffix];
    let w = side_mid + 1;
    let mut dp = vec![0u32; (base_mid + 1) * w];
    for i in (0..base_mid).rev() {
        for j in (0..side_mid).rev() {
            dp[i * w + j] = if a[i] == b[j] {
                dp[(i + 1) * w + j + 1] + 1
            } else {
                dp[(i + 1) * w + j].max(dp[i * w + j + 1])
            };
        }
    }
    let mut hunks = Vec::new();
    let mut base_pos = 0usize;
    let mut side_pos = 0usize;
    let mut i = 0usize;
    let mut j = 0usize;
    while i < base_mid && j < side_mid {
        if a[i] == b[j] {
            if i > base_pos || j > side_pos {
                hunks.push(Hunk {
                    base_start: prefix + base_pos,
                    base_end: prefix + i,
                    lines: b[side_pos..j].to_vec(),
                });
            }
            i += 1;
            j += 1;
            base_pos = i;
            side_pos = j;
        } else if dp[(i + 1) * w + j] >= dp[i * w + j + 1] {
            i += 1;
        } else {
            j += 1;
        }
    }
    if base_pos < base_mid || side_pos < side_mid {
        hunks.push(Hunk {
            base_start: prefix + base_pos,
            base_end: prefix + base_mid,
            lines: b[side_pos..side_mid].to_vec(),
        });
    }
    hunks
}

/// Character-level three-way merge for a single line (or single-line block).
fn merge_single_line(base: &str, local: &str, remote: &str) -> (String, bool) {
    if local == remote {
        return (local.to_string(), false);
    }
    if remote == base {
        return (local.to_string(), false);
    }
    if local == base {
        return (remote.to_string(), false);
    }
    let base_chars: Vec<char> = base.chars().collect();
    let local_chars: Vec<char> = local.chars().collect();
    let remote_chars: Vec<char> = remote.chars().collect();
    let l_edit = single_edit(&base_chars, &local_chars);
    let r_edit = single_edit(&base_chars, &remote_chars);
    match (l_edit, r_edit) {
        (Some(le), Some(re)) => {
            let (ls, le_end, l_ins) = le;
            let (rs, re_end, r_ins) = re;
            let l_insert = ls == le_end;
            let r_insert = rs == re_end;
            if l_insert && r_insert {
                if ls == rs {
                    // Two insertions at the same point: keep both.
                    let mut out = String::new();
                    out.extend(base_chars[..ls].iter());
                    out.extend(l_ins.iter());
                    out.extend(r_ins.iter());
                    out.extend(base_chars[ls..].iter());
                    return (out, false);
                }
                return apply_two_edits(&base_chars, (ls, le_end, &l_ins), (rs, re_end, &r_ins))
                    .map(|s| (s, false))
                    .unwrap_or_else(|| (local.to_string(), true));
            }
            if le_end <= rs || re_end <= ls {
                // Disjoint edits.
                return apply_two_edits(&base_chars, (ls, le_end, &l_ins), (rs, re_end, &r_ins))
                    .map(|s| (s, false))
                    .unwrap_or_else(|| (local.to_string(), true));
            }
            (local.to_string(), true)
        }
        _ => (local.to_string(), true),
    }
}

/// Single contiguous edit turning `base` into `side`: `(start, end, inserted)`
/// in char indices.
fn single_edit(base: &[char], side: &[char]) -> Option<(usize, usize, Vec<char>)> {
    let mut prefix = 0usize;
    while prefix < base.len() && prefix < side.len() && base[prefix] == side[prefix] {
        prefix += 1;
    }
    let mut suffix = 0usize;
    while suffix < base.len() - prefix
        && suffix < side.len() - prefix
        && base[base.len() - 1 - suffix] == side[side.len() - 1 - suffix]
    {
        suffix += 1;
    }
    Some((
        prefix,
        base.len() - suffix,
        side[prefix..side.len() - suffix].to_vec(),
    ))
}

fn apply_two_edits(
    base: &[char],
    a: (usize, usize, &Vec<char>),
    b: (usize, usize, &Vec<char>),
) -> Option<String> {
    let mut edits = vec![a, b];
    edits.sort_by_key(|(start, _, _)| *start);
    // Check non-overlap.
    if edits[0].1 > edits[1].0 {
        return None;
    }
    let mut out = String::new();
    let mut cursor = 0usize;
    for (start, end, ins) in edits {
        if start < cursor {
            return None;
        }
        out.extend(base[cursor..start].iter());
        out.extend(ins.iter());
        cursor = end;
    }
    out.extend(base[cursor..].iter());
    Some(out)
}

/* -------------------------------------------------------------------------- */
/* Tests                                                                      */
/* -------------------------------------------------------------------------- */

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn split_and_render_roundtrip_preserves_formatting() {
        let md = "# 标题\n\n第一段\n\n- 项目一\n- 项目二\n\n> 引用\n>\n> 第二行\n";
        let doc = BlockDoc::parse(md);
        assert_eq!(doc.texts(), vec!["# 标题", "第一段", "- 项目一\n- 项目二", "> 引用\n>\n> 第二行"]);
        assert_eq!(doc.render(), md);
    }

    #[test]
    fn fences_callouts_and_details_keep_inner_blank_lines() {
        let md = "前\n\n```rust\nfn a() {}\n\nfn b() {}\n```\n\n:::info\n第一段\n\n第二段\n:::\n\n<details markdown=\"1\">\n<summary>标题</summary>\n\n内容\n\n</details>\n\n尾";
        let doc = BlockDoc::parse(md);
        assert_eq!(doc.nodes.len(), 5);
        assert!(doc.nodes[1].text.starts_with("```rust"));
        assert!(doc.nodes[1].text.contains("\n\nfn b"));
        assert!(doc.nodes[2].text.starts_with(":::info"));
        assert!(doc.nodes[2].text.contains("\n\n第二段"));
        assert!(doc.nodes[3].text.starts_with("<details"));
        assert!(doc.nodes[3].text.contains("\n\n内容"));
        assert_eq!(doc.render(), md);
    }

    #[test]
    fn repeated_blocks_resolve_by_hint() {
        let blocks = vec!["重复".to_string(), "其它".to_string(), "重复".to_string()];
        let hash = text_fingerprint("重复");
        assert_eq!(find_block_index(&blocks, &hash, None), Some(0));
        assert_eq!(find_block_index(&blocks, &hash, Some(2)), Some(2));
        assert_eq!(find_block_index(&blocks, &hash, Some(1)), Some(2));
    }

    #[test]
    fn table_parse_handles_escaped_pipes_and_sidecars() {
        let block = "| 名称 | 说明 |\n| --- | :---: |\n| a \\| b | 文本 |\n<!-- znotes-table {\"cols\":[100]} -->";
        let table = parse_table_block(block).expect("table");
        assert_eq!(table.header, vec!["名称", "说明"]);
        assert_eq!(table.delimiter, vec!["---", ":---:"]);
        assert_eq!(table.rows[0], vec!["a \\| b", "文本"]);
        assert_eq!(table.tail, "\n<!-- znotes-table {\"cols\":[100]} -->");
        let updated = update_table_cell(block, 1, 0, "c | d").unwrap();
        let reparsed = parse_table_block(&updated).unwrap();
        assert_eq!(reparsed.rows[0][0], "c \\| d");
        assert!(updated.ends_with("<!-- znotes-table {\"cols\":[100]} -->"));
    }

    #[test]
    fn concurrent_edits_on_different_blocks_both_apply() {
        let base = vec!["块一".to_string(), "块二".to_string(), "块三".to_string()];
        let a_ops = diff_blocks(&base, &["块一改".into(), "块二".into(), "块三".into()]);
        let b_ops = diff_blocks(&base, &["块一".into(), "块二".into(), "块三改".into()]);
        let mut doc = BlockDoc::parse("块一\n\n块二\n\n块三\n");
        let ra = apply_block_ops(&mut doc, &a_ops);
        let rb = apply_block_ops(&mut doc, &b_ops);
        assert!(matches!(ra[0], BlockOpResult::Ok { .. }));
        assert!(matches!(rb[0], BlockOpResult::Ok { .. }));
        assert_eq!(doc.texts(), vec!["块一改", "块二", "块三改"]);
    }

    #[test]
    fn concurrent_edits_on_different_table_cells_both_apply() {
        let base_block = "| 列一 | 列二 |\n| --- | --- |\n| A | B |";
        let mut doc = BlockDoc::parse(base_block);
        let base = vec![base_block.to_string()];
        let local_a = "| 列一 | 列二 |\n| --- | --- |\n| A1 | B |";
        let local_b = "| 列一 | 列二 |\n| --- | --- |\n| A | B1 |";
        let a_ops = diff_blocks(&base, &[local_a.to_string()]);
        let b_ops = diff_blocks(&base, &[local_b.to_string()]);
        assert!(matches!(a_ops[0], BlockOp::UpdateCell { .. }));
        assert!(matches!(b_ops[0], BlockOp::UpdateCell { .. }));
        let ra = apply_block_ops(&mut doc, &a_ops);
        let rb = apply_block_ops(&mut doc, &b_ops);
        assert!(matches!(ra[0], BlockOpResult::Ok { .. }), "{ra:?}");
        assert!(matches!(rb[0], BlockOpResult::Ok { .. }), "{rb:?}");
        let table = parse_table_block(&doc.nodes[0].text).unwrap();
        assert_eq!(table.rows[0], vec!["A1", "B1"]);
    }

    #[test]
    fn same_block_conflict_merges_non_overlapping_lines() {
        let base = "第一行\n第二行\n第三行";
        let local = "第一行改\n第二行\n第三行";
        let remote = "第一行\n第二行\n第三行改";
        let (merged, conflict) = merge_block_text(base, local, remote);
        assert!(!conflict);
        assert_eq!(merged, "第一行改\n第二行\n第三行改");
    }

    #[test]
    fn same_block_same_line_conflict_keeps_local_and_flags() {
        let (merged, conflict) = merge_block_text("同一行", "本地改", "远端改");
        assert!(conflict);
        assert_eq!(merged, "本地改");
        // Non-overlapping character edits on one line merge cleanly.
        let (merged, conflict) = merge_block_text("abcdef", "Xbcdef", "abcdeY");
        assert!(!conflict);
        assert_eq!(merged, "XbcdeY");
    }

    #[test]
    fn remote_ops_apply_while_local_has_pending_edits_on_other_blocks() {
        let mut local_doc = BlockDoc::parse("本地改一\n\n块二\n\n块三\n");
        let mut baseline = vec!["块一".to_string(), "块二".to_string(), "块三".to_string()];
        let ops = diff_blocks(&baseline.clone(), &["块一".into(), "块二".into(), "块三改".into()]);
        let outcome = apply_remote_ops(&mut local_doc, &mut baseline, &ops);
        assert!(outcome.local_changed);
        assert!(!outcome.need_resync);
        assert_eq!(outcome.conflicts, 0);
        assert_eq!(local_doc.texts(), vec!["本地改一", "块二", "块三改"]);
        assert_eq!(baseline, vec!["块一", "块二", "块三改"]);
    }

    #[test]
    fn remote_ops_merge_same_block_while_local_edited_it() {
        let mut local_doc = BlockDoc::parse("第一行本地\n第二行\n第三行\n");
        let mut baseline = vec!["第一行\n第二行\n第三行".to_string()];
        let ops = diff_blocks(
            &baseline.clone(),
            &["第一行\n第二行\n第三行远端".to_string()],
        );
        let outcome = apply_remote_ops(&mut local_doc, &mut baseline, &ops);
        assert!(outcome.local_changed);
        assert_eq!(outcome.conflicts, 0);
        assert_eq!(local_doc.nodes[0].text, "第一行本地\n第二行\n第三行远端");
    }

    #[test]
    fn insert_and_delete_ops_anchor_correctly() {
        let mut doc = BlockDoc::parse("甲\n\n乙\n\n丙\n");
        let ops = vec![
            BlockOp::Insert {
                after_hash: Some(text_fingerprint("甲")),
                before_hash: None,
                content: "新".into(),
                hint: None,
            },
            BlockOp::Delete {
                base_hash: text_fingerprint("乙"),
                hint: Some(1),
            },
        ];
        let results = apply_block_ops(&mut doc, &ops);
        assert!(matches!(results[0], BlockOpResult::Ok { index: 1, .. }));
        assert!(matches!(results[1], BlockOpResult::Ok { .. }));
        assert_eq!(doc.texts(), vec!["甲", "新", "丙"]);
        assert_eq!(doc.render(), "甲\n\n新\n\n丙\n");
    }

    #[test]
    fn move_op_reorders_blocks() {
        let mut doc = BlockDoc::parse("甲\n\n乙\n\n丙\n");
        let results = apply_block_ops(
            &mut doc,
            &[BlockOp::Move {
                base_hash: text_fingerprint("丙"),
                after_hash: Some(text_fingerprint("甲")),
                before_hash: None,
                hint: Some(2),
            }],
        );
        assert!(matches!(results[0], BlockOpResult::Ok { index: 1, .. }));
        assert_eq!(doc.texts(), vec!["甲", "丙", "乙"]);
        assert_eq!(doc.render(), "甲\n\n丙\n\n乙\n");
    }

    #[test]
    fn ack_results_merge_same_block_conflict_and_advance_baseline() {
        let base = "行一\n行二\n行三";
        let local = "行一本地\n行二\n行三";
        let remote = "行一\n行二\n行三远端";
        let mut local_doc = BlockDoc::parse(local);
        let mut baseline = vec![base.to_string()];
        let ops = vec![BlockOp::Update {
            base_hash: text_fingerprint(base),
            content: local.to_string(),
            hint: Some(0),
        }];
        let results = vec![BlockOpResult::Conflict {
            index: 0,
            hash: text_fingerprint(remote),
            content: remote.to_string(),
            row: None,
            col: None,
            cell_hash: None,
            cell_content: None,
        }];
        let outcome = apply_ack_results(&mut local_doc, &mut baseline, &ops, &results);
        assert!(outcome.local_changed);
        assert_eq!(outcome.conflicts, 1);
        assert_eq!(local_doc.nodes[0].text, "行一本地\n行二\n行三远端");
        assert_eq!(baseline, vec![remote.to_string()]);
    }

    #[test]
    fn split_keeps_extra_blank_lines_and_repeated_blocks() {
        let md = "甲\n\n\n\n甲\n\n乙\n";
        let doc = BlockDoc::parse(md);
        assert_eq!(doc.texts(), vec!["甲", "甲", "乙"]);
        assert_eq!(doc.render(), md);
    }

    #[test]
    fn op_json_uses_compact_tagged_shape() {
        let op = BlockOp::UpdateCell {
            base_hash: "h".into(),
            row: 1,
            col: 0,
            base_cell_hash: "c".into(),
            content: "x".into(),
            hint: Some(2),
        };
        let value = serde_json::to_value(&op).unwrap();
        assert_eq!(value["op"], "update_cell");
        assert_eq!(value["row"], 1);
        let back: BlockOp = serde_json::from_value(value).unwrap();
        assert_eq!(back, op);
    }
}
