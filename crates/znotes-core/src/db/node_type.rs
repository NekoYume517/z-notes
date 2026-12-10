//! Note sub-types and switching between them (N36).
//!
//! A note is a `nodes` row with `type = 'note'`. Which *kind* of note it is —
//! plain text, a task list, a board, a whiteboard or a table — is the
//! `note_type` column added by migration 5 ([`super::schema::SCHEMA_V5`]).
//! Keeping the sub-type in its own column means the tree, the soft-delete/trash
//! path, note CRUD and every existing query keep working unchanged: nothing
//! reads `note_type` except this module.
//!
//! What this module owns
//! ---------------------
//! * [`NoteType`] — the five sub-types and their wire spellings.
//! * [`get_note_type`] / [`set_note_type`] — read and persist the sub-type.
//! * [`switch_note_type`] — change a note's type **and migrate its blocks** so
//!   the target view has something to show.
//! * [`plan_switch`] — the pure, database-free content mapping behind the
//!   switch, so every transition can be unit-tested without a connection.
//!
//! The content model
//! -----------------
//! Conversions run through a small, uniform intermediate:
//!
//! ```text
//! stored blocks ──extract──▶ Vec<Item> ──render──▶ blocks for the target
//! ```
//!
//! where an [`Item`] is a task (text + checked state), a Markdown table, or an
//! opaque passthrough block (heading, code, image, …). This lets every source
//! feed every target without a per-pair matrix of bespoke functions:
//!
//! * **text → task** — list items become tasks (`- [x] foo` keeps `checked`);
//! * **task → board** — tasks are regrouped into 未完成 / 已完成 columns;
//! * **text ↔ table** — a Markdown table (GFM source) and a `table` block are
//!   the same content in two spellings, so both directions are lossless;
//! * **whiteboard** — a *view* (N35), not a content format: switching to it
//!   rewrites no blocks, and it is only allowed for a note that already has
//!   heading structure (the canvas lays cards out by heading).
//!
//! Lossy transitions return [`SwitchWarning`]s so the UI can ask the user to
//! confirm; a disallowed transition is an [`NoteTypeError::Invalid`].

use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use thiserror::Error;

use super::block::{blocks_for_node, replace_blocks, BlockInput, SaveBlocksError};
use super::{Block, DbError};

/* -------------------------------------------------------------------------- */
/* Types                                                                       */
/* -------------------------------------------------------------------------- */

/// Errors raised by note-type operations.
#[derive(Debug, Error)]
pub enum NoteTypeError {
    /// The caller supplied something the contract does not allow (an unknown
    /// type, a whiteboard switch on a note without headings, …).
    #[error("invalid input: {0}")]
    Invalid(String),
    /// The node id is missing, soft-deleted, or not a note.
    #[error("{0} not found")]
    NotFound(String),
    /// Underlying SQLite failure.
    #[error("sqlite error: {0}")]
    Sqlite(#[from] rusqlite::Error),
    /// Underlying database failure.
    #[error(transparent)]
    Db(#[from] DbError),
    /// A block set could not be rewritten during the switch.
    #[error(transparent)]
    Blocks(#[from] SaveBlocksError),
}

/// Convenience alias for results produced by this module.
pub type NoteTypeResult<T> = Result<T, NoteTypeError>;

/// The kind of a note. Stored in `nodes.note_type` as the snake_case spelling.
///
/// Serialises to/from exactly the strings [`NoteType::as_str`] produces, so the
/// database, the JSON wire shape and the frontend `NoteType` union agree.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum NoteType {
    /// Free-flowing text (the default for every pre-existing note).
    Text,
    /// A checklist of tasks, each with a checked state.
    Task,
    /// Tasks grouped into 未完成 / 已完成 columns.
    Board,
    /// A spatial canvas over the note's blocks (N35).
    Whiteboard,
    /// A Markdown table.
    Table,
}

/// Every note type, in the order the UI lists them.
pub const NOTE_TYPES: [NoteType; 5] = [
    NoteType::Text,
    NoteType::Task,
    NoteType::Board,
    NoteType::Whiteboard,
    NoteType::Table,
];

impl NoteType {
    /// Parse the wire/DB spelling. Blank defaults to [`NoteType::Text`]; the
    /// `canvas` alias is accepted for the whiteboard because older briefs used
    /// that word.
    pub fn parse(raw: &str) -> NoteTypeResult<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "" | "text" => Ok(NoteType::Text),
            "task" => Ok(NoteType::Task),
            "board" => Ok(NoteType::Board),
            "whiteboard" | "canvas" => Ok(NoteType::Whiteboard),
            "table" => Ok(NoteType::Table),
            other => Err(NoteTypeError::Invalid(format!(
                "unsupported note type `{other}` (expected text, task, board, whiteboard or table)"
            ))),
        }
    }

    /// The canonical spelling stored in the database and sent over IPC.
    pub fn as_str(self) -> &'static str {
        match self {
            NoteType::Text => "text",
            NoteType::Task => "task",
            NoteType::Board => "board",
            NoteType::Whiteboard => "whiteboard",
            NoteType::Table => "table",
        }
    }

    /// The Chinese label the UI shows on the type badge / menu.
    pub fn label(self) -> &'static str {
        match self {
            NoteType::Text => "文本",
            NoteType::Task => "任务",
            NoteType::Board => "看板",
            NoteType::Whiteboard => "白板",
            NoteType::Table => "表格",
        }
    }
}

/// One warning a lossy switch returns, so the UI can ask before applying it.
///
/// `code` is the stable machine-readable key the frontend branches on; `message`
/// is the human sentence shown in the confirmation dialog.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SwitchWarning {
    pub code: String,
    pub message: String,
}

impl SwitchWarning {
    fn new(code: impl Into<String>, message: impl Into<String>) -> Self {
        Self {
            code: code.into(),
            message: message.into(),
        }
    }
}

/// The outcome of a real switch: the types involved and any warnings.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SwitchOutcome {
    pub from: NoteType,
    pub to: NoteType,
    pub warnings: Vec<SwitchWarning>,
}

/// The planned block rewrite plus its warnings.
///
/// `blocks == None` means "leave the stored blocks alone" (a whiteboard switch,
/// or a no-op); `Some` is the full replacement set the switch will store.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SwitchPlan {
    pub blocks: Option<Vec<BlockInput>>,
    pub warnings: Vec<SwitchWarning>,
}

/* -------------------------------------------------------------------------- */
/* Reading / writing the sub-type                                              */
/* -------------------------------------------------------------------------- */

/// Confirm the node exists, is not soft-deleted, and is a note (`type='note'`).
fn ensure_note(conn: &Connection, id: i64) -> NoteTypeResult<()> {
    let row: Option<(String, i64)> = conn
        .query_row("SELECT type, deleted FROM nodes WHERE id = ?1", [id], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?))
        })
        .optional()?;
    match row {
        Some((node_type, 0)) if node_type == "note" => Ok(()),
        _ => Err(NoteTypeError::NotFound(format!("note {id}"))),
    }
}

/// Read a note's sub-type. Defaults to [`NoteType::Text`] for a row whose
/// `note_type` is null or unrecognised, so an older/foreign value never fails a
/// read.
pub fn get_note_type(conn: &Connection, id: i64) -> NoteTypeResult<NoteType> {
    ensure_note(conn, id)?;
    let raw: Option<Option<String>> = conn
        .query_row("SELECT note_type FROM nodes WHERE id = ?1", [id], |row| {
            row.get::<_, Option<String>>(0)
        })
        .optional()?;
    Ok(raw
        .flatten()
        .and_then(|value| NoteType::parse(&value).ok())
        .unwrap_or(NoteType::Text))
}

/// Persist a note's sub-type (without touching its blocks). Returns the stored
/// value. Used by callers that have already migrated content themselves.
pub fn set_note_type(conn: &Connection, id: i64, target: NoteType) -> NoteTypeResult<NoteType> {
    ensure_note(conn, id)?;
    conn.execute(
        "UPDATE nodes SET note_type = ?1, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') \
         WHERE id = ?2",
        params![target.as_str(), id],
    )?;
    Ok(target)
}

/* -------------------------------------------------------------------------- */
/* Switching                                                                   */
/* -------------------------------------------------------------------------- */

/// Whether a block set has any heading structure the whiteboard can lay out by.
///
/// N35 projects blocks into cards keyed on headings; a note with no heading has
/// no structure to draw, so the whiteboard stays closed for it.
pub fn has_heading_structure(blocks: &[Block]) -> bool {
    blocks.iter().any(|block| {
        block.block_type == "heading" || props_level(&block.props) > 0
    })
}

/// Validate that `target` may be entered from the current block set, without
/// writing anything. Only the whiteboard imposes a precondition.
pub fn can_switch_to(target: NoteType, blocks: &[Block]) -> NoteTypeResult<()> {
    if target == NoteType::Whiteboard && !has_heading_structure(blocks) {
        return Err(NoteTypeError::Invalid(
            "白板视图仅对含标题结构的笔记开放（至少需要一个标题块）".into(),
        ));
    }
    Ok(())
}

/// Plan the content migration for switching `from` → `to` (no database access).
///
/// Returns the block set to store (or `None` to leave blocks untouched) and any
/// warnings. A precondition failure (whiteboard without headings) is an
/// [`NoteTypeError::Invalid`].
pub fn plan_switch(
    blocks: &[Block],
    from: NoteType,
    to: NoteType,
) -> NoteTypeResult<SwitchPlan> {
    if from == to {
        return Ok(SwitchPlan {
            blocks: None,
            warnings: Vec::new(),
        });
    }
    can_switch_to(to, blocks)?;

    // The whiteboard is a presentation of the existing blocks, never a rewrite.
    if to == NoteType::Whiteboard {
        return Ok(SwitchPlan {
            blocks: None,
            warnings: Vec::new(),
        });
    }

    let items = extract_items(blocks);
    let mut warnings = Vec::new();
    if to == NoteType::Board {
        warnings.push(SwitchWarning::new(
            "order_lost",
            "看板按完成状态分列（未完成 / 已完成），任务的手写顺序会被打乱；切回任务后无法恢复原来的排列。",
        ));
    }
    let rendered = render_items(&items, to);
    Ok(SwitchPlan {
        blocks: Some(rendered),
        warnings,
    })
}

/// Switch a note's sub-type, migrating its blocks to the target representation.
///
/// This is the one write entry point: it reads the stored blocks, plans the
/// migration, stores the replacement block set and the new `note_type` in a
/// single transaction, then rebuilds the outgoing-link index (a wholesale block
/// replace cascades `links` rows away, exactly like [`crate::note::save_note`]).
/// A no-op (`from == to`) changes nothing. A rejected switch (whiteboard without
/// headings) returns [`NoteTypeError::Invalid`] and leaves the note untouched.
pub fn switch_note_type(
    conn: &Connection,
    id: i64,
    target: NoteType,
) -> NoteTypeResult<SwitchOutcome> {
    ensure_note(conn, id)?;
    let from = get_note_type(conn, id)?;
    if from == target {
        return Ok(SwitchOutcome {
            from,
            to: target,
            warnings: Vec::new(),
        });
    }

    let blocks = blocks_for_node(conn, id)?;
    let plan = plan_switch(&blocks, from, target)?;

    let tx = conn.unchecked_transaction()?;
    if let Some(ref replacement) = plan.blocks {
        replace_blocks(&tx, id, replacement)?;
    }
    tx.execute(
        "UPDATE nodes SET note_type = ?1, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') \
         WHERE id = ?2",
        params![target.as_str(), id],
    )?;
    tx.commit()?;

    // The block replace deleted the old rows (and their `links`), so rebuild the
    // note's outgoing links from the bodies now stored. Best-effort, like
    // `save_note`: the switch is already committed.
    if plan.blocks.is_some() {
        if let Ok(stored) = blocks_for_node(conn, id) {
            for block in &stored {
                let _ = crate::index::backlinks::reindex_block(conn, block.id, &block.content);
            }
        }
    }

    Ok(SwitchOutcome {
        from,
        to: target,
        warnings: plan.warnings,
    })
}

/* -------------------------------------------------------------------------- */
/* Content model: blocks -> items -> blocks                                    */
/* -------------------------------------------------------------------------- */

/// One logical unit of content, independent of which view renders it.
#[derive(Debug, Clone, PartialEq, Eq)]
enum Item {
    /// A task: its text and whether it is done.
    Task { text: String, checked: bool },
    /// A Markdown table, kept as its GFM source.
    Table { gfm: String },
    /// Any other block, carried through unchanged.
    Block(BlockInput),
}

/// List kinds that carry one item each (bullet / ordered / task).
fn is_list_like(block_type: &str) -> bool {
    matches!(
        block_type,
        "bullet"
            | "list_item"
            | "ordered"
            | "ordered_list"
            | "task"
            | "task_item"
            | "bullet_list"
            | "task_list"
    )
}

/// Extract the intermediate items from a stored block set.
fn extract_items(blocks: &[Block]) -> Vec<Item> {
    let mut items = Vec::new();
    for block in blocks {
        extract_block(block, &mut items);
    }
    items
}

fn extract_block(block: &Block, items: &mut Vec<Item>) {
    let kind = block.block_type.as_str();
    if kind == "table" {
        items.push(Item::Table {
            gfm: block.content.trim().to_string(),
        });
        return;
    }
    if is_list_like(kind) {
        let (checked, text) = list_item_state(&block.content, &block.props);
        items.push(Item::Task { text, checked });
        return;
    }
    // A paragraph (or raw block) can hold Markdown: a table, a list, or prose.
    if matches!(kind, "paragraph" | "raw_block") {
        if looks_like_table(&block.content) {
            items.push(Item::Table {
                gfm: block.content.trim().to_string(),
            });
            return;
        }
        if block.content.lines().any(|line| parse_task_line(line).is_some()) {
            split_list_paragraph(&block.content, items);
            return;
        }
    }
    items.push(Item::Block(passthrough(block)));
}

/// The checked state and text of a list-like block. A leading `[ ]` / `[x]` in
/// the content wins, then the `checked` prop; either way the marker is stripped
/// from the text so a round-trip does not accumulate `[x]` prefixes.
fn list_item_state(content: &str, props: &str) -> (bool, String) {
    if let Some(rest) = content
        .strip_prefix("[x] ")
        .or_else(|| content.strip_prefix("[X] "))
    {
        return (true, rest.to_string());
    }
    if let Some(rest) = content.strip_prefix("[ ] ") {
        return (false, rest.to_string());
    }
    (props_checked(props), content.to_string())
}

/// Split a paragraph that mixes prose and list lines into paragraph runs and
/// task items, preserving order.
fn split_list_paragraph(content: &str, items: &mut Vec<Item>) {
    let mut para = String::new();
    let flush = |para: &mut String, items: &mut Vec<Item>| {
        if !para.trim().is_empty() {
            items.push(Item::Block(BlockInput::new(
                None,
                "paragraph",
                i64::MAX,
                para.trim_end().to_string(),
            )));
        }
        para.clear();
    };
    for line in content.split('\n') {
        if let Some((checked, text)) = parse_task_line(line) {
            flush(&mut para, items);
            items.push(Item::Task { text, checked });
        } else {
            if !para.is_empty() {
                para.push('\n');
            }
            para.push_str(line);
        }
    }
    flush(&mut para, items);
}

/// Render intermediate items into the block set a target view expects.
fn render_items(items: &[Item], target: NoteType) -> Vec<BlockInput> {
    let mut out: Vec<BlockInput> = Vec::new();
    match target {
        NoteType::Board => {
            // Non-task content first (so headings stay on top), then the todo
            // column, then the done column — the grouping that loses order.
            let mut others: Vec<BlockInput> = Vec::new();
            let mut todo: Vec<&Item> = Vec::new();
            let mut done: Vec<&Item> = Vec::new();
            for item in items {
                match item {
                    Item::Task { checked, .. } => {
                        if *checked {
                            done.push(item);
                        } else {
                            todo.push(item);
                        }
                    }
                    Item::Table { gfm } => others.push(table_block(gfm)),
                    Item::Block(block) => others.push(block.clone()),
                }
            }
            out.extend(others);
            for item in todo.into_iter().chain(done) {
                if let Item::Task { text, checked } = item {
                    out.push(task_block(text, *checked));
                }
            }
        }
        _ => {
            for item in items {
                match item {
                    Item::Task { text, checked } => match target {
                        NoteType::Task => out.push(task_block(text, *checked)),
                        // Text encodes the state inline so text → task can read
                        // it back; a bullet block's `- ` marker is added when
                        // rendered to Markdown.
                        NoteType::Text => out.push(BlockInput::new(
                            None,
                            "bullet",
                            i64::MAX,
                            task_to_text(text, *checked),
                        )),
                        // Table cannot hold tasks; keep them as a checklist line.
                        _ => out.push(BlockInput::new(
                            None,
                            "paragraph",
                            i64::MAX,
                            format!("- {}", task_to_text(text, *checked)),
                        )),
                    },
                    Item::Table { gfm } => match target {
                        NoteType::Table => out.push(table_block(gfm)),
                        _ => out.push(BlockInput::new(None, "paragraph", i64::MAX, gfm.clone())),
                    },
                    Item::Block(block) => out.push(block.clone()),
                }
            }
        }
    }
    for (index, block) in out.iter_mut().enumerate() {
        block.sort = index as i64;
        block.parent_block_id = None;
    }
    out
}

/// A fresh task block.
fn task_block(text: &str, checked: bool) -> BlockInput {
    let mut block = BlockInput::new(None, "task", i64::MAX, text.to_string());
    block.props = format!("{{\"checked\":{checked}}}");
    block
}

/// An unchanged block, keyed for re-insertion.
fn passthrough(block: &Block) -> BlockInput {
    BlockInput {
        uid: Some(block.uid.clone()),
        parent_block_id: None,
        block_type: block.block_type.clone(),
        sort: block.sort,
        content: block.content.clone(),
        props: if block.props.trim().is_empty() {
            "{}".to_string()
        } else {
            block.props.clone()
        },
    }
}

/// A text spelling of a task that carries the checked state as `[x]` / `[ ]`.
fn task_to_text(text: &str, checked: bool) -> String {
    format!("[{}] {}", if checked { "x" } else { " " }, text)
}

fn table_block(gfm: &str) -> BlockInput {
    BlockInput::new(None, "table", i64::MAX, gfm.to_string())
}

/* -------------------------------------------------------------------------- */
/* Small parsers (no serde_json dependency)                                    */
/* -------------------------------------------------------------------------- */

/// Whether a props blob marks the block checked (`{"checked":true}`).
fn props_checked(props: &str) -> bool {
    let compact: String = props.chars().filter(|c| !c.is_whitespace()).collect();
    compact.contains("\"checked\":true")
}

/// The heading level from a props blob (`{"level":2}` → 2), or 0.
fn props_level(props: &str) -> u32 {
    let compact: String = props.chars().filter(|c| !c.is_whitespace()).collect();
    let Some(index) = compact.find("\"level\":") else {
        return 0;
    };
    let rest = &compact[index + "\"level\":".len()..];
    rest.chars()
        .take_while(|c| c.is_ascii_digit())
        .collect::<String>()
        .parse()
        .unwrap_or(0)
}

/// Parse one Markdown list line into `(checked, text)`.
///
/// Recognises `- `, `* `, `+ ` and `N. ` markers, then an optional GFM task
/// checkbox (`[ ] ` / `[x] `). Returns `None` when the line is not a list item.
fn parse_task_line(line: &str) -> Option<(bool, String)> {
    let trimmed = line.trim_start();
    let rest = if let Some(rest) = trimmed
        .strip_prefix("- ")
        .or_else(|| trimmed.strip_prefix("* "))
        .or_else(|| trimmed.strip_prefix("+ "))
    {
        rest
    } else {
        let digits = trimmed
            .char_indices()
            .take_while(|(_, c)| c.is_ascii_digit())
            .map(|(i, c)| i + c.len_utf8())
            .last()?;
        trimmed.get(digits..)?.strip_prefix(". ")?
    };
    if let Some(text) = rest
        .strip_prefix("[x] ")
        .or_else(|| rest.strip_prefix("[X] "))
    {
        Some((true, text.to_string()))
    } else if let Some(text) = rest.strip_prefix("[ ] ") {
        Some((false, text.to_string()))
    } else {
        Some((false, rest.to_string()))
    }
}

/// A GFM table separator row such as `|---|:--:|`.
fn is_table_separator(line: &str) -> bool {
    let trimmed = line.trim();
    !trimmed.is_empty()
        && trimmed.contains('|')
        && trimmed.contains('-')
        && trimmed
            .chars()
            .all(|c| matches!(c, '|' | '-' | ':' | ' ' | '\t'))
}

/// Whether a block's content is a Markdown table (a header row followed by a
/// separator row).
fn looks_like_table(content: &str) -> bool {
    let lines: Vec<&str> = content.lines().collect();
    lines
        .windows(2)
        .any(|pair| pair[0].contains('|') && is_table_separator(pair[1]))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn block(id: i64, uid: &str, block_type: &str, content: &str, props: &str) -> Block {
        Block {
            id,
            uid: uid.to_string(),
            node_id: 1,
            parent_block_id: None,
            block_type: block_type.to_string(),
            sort: id,
            content: content.to_string(),
            props: props.to_string(),
            created_at: String::new(),
            updated_at: String::new(),
        }
    }

    #[test]
    fn note_type_spellings_round_trip() {
        for note_type in NOTE_TYPES {
            assert_eq!(NoteType::parse(note_type.as_str()).unwrap(), note_type);
        }
        assert_eq!(NoteType::parse("").unwrap(), NoteType::Text);
        assert_eq!(NoteType::parse("canvas").unwrap(), NoteType::Whiteboard);
        assert!(NoteType::parse("gallery").is_err());
    }

    #[test]
    fn parse_task_line_reads_markers_and_checkboxes() {
        assert_eq!(parse_task_line("- foo"), Some((false, "foo".into())));
        assert_eq!(parse_task_line("- [x] done"), Some((true, "done".into())));
        assert_eq!(parse_task_line("1. [ ] todo"), Some((false, "todo".into())));
        assert_eq!(parse_task_line("* plain"), Some((false, "plain".into())));
        assert_eq!(parse_task_line("just prose"), None);
    }

    #[test]
    fn props_helpers_read_compact_json() {
        assert!(props_checked("{ \"checked\": true }"));
        assert!(!props_checked("{}"));
        assert_eq!(props_level("{\"level\":3}"), 3);
        assert_eq!(props_level("{}"), 0);
    }

    #[test]
    fn table_detection_needs_header_and_separator() {
        assert!(looks_like_table("| a | b |\n| --- | --- |\n| 1 | 2 |"));
        assert!(!looks_like_table("a | b"));
        assert!(!looks_like_table("just text"));
    }

    #[test]
    fn text_to_task_turns_list_items_into_tasks() {
        let blocks = vec![
            block(0, "u0", "paragraph", "- [x] ship it\n- [ ] test it", "{}"),
        ];
        let plan = plan_switch(&blocks, NoteType::Text, NoteType::Task).unwrap();
        let out = plan.blocks.unwrap();
        assert_eq!(out.len(), 2);
        assert_eq!(out[0].block_type, "task");
        assert_eq!(out[0].content, "ship it");
        assert_eq!(out[0].props, "{\"checked\":true}");
        assert_eq!(out[1].content, "test it");
        assert_eq!(out[1].props, "{\"checked\":false}");
    }

    #[test]
    fn task_to_board_groups_and_warns() {
        let blocks = vec![
            block(0, "u0", "task", "done", "{\"checked\":true}"),
            block(1, "u1", "task", "todo", "{\"checked\":false}"),
        ];
        let plan = plan_switch(&blocks, NoteType::Task, NoteType::Board).unwrap();
        assert_eq!(plan.warnings[0].code, "order_lost");
        let out = plan.blocks.unwrap();
        // todo first, then done
        assert_eq!(out[0].content, "todo");
        assert_eq!(out[1].content, "done");
        assert_eq!(out[0].block_type, "task");
    }

    #[test]
    fn whiteboard_requires_headings() {
        let no_heading = vec![block(0, "u0", "paragraph", "body", "{}")];
        assert!(plan_switch(&no_heading, NoteType::Text, NoteType::Whiteboard).is_err());
        let with_heading = vec![
            block(0, "u0", "heading", "Title", "{\"level\":1}"),
            block(1, "u1", "paragraph", "body", "{}"),
        ];
        let plan = plan_switch(&with_heading, NoteType::Text, NoteType::Whiteboard).unwrap();
        assert!(plan.blocks.is_none(), "whiteboard rewrites no blocks");
    }
}
