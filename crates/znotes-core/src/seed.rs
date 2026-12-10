//! First-run content for a brand-new vault (N78).
//!
//! Opening an empty vault should not greet the user with a blank note list, so
//! [`seed_if_empty`] writes two root notes the first time it sees a vault that
//! has never held a single node:
//!
//! 1. **欢迎使用 Z-Notes** — the positioning (find any note in three seconds),
//!    the local-first promise, the common shortcuts, and how to create and
//!    search notes;
//! 2. **使用教程（随便改）** — an editable sandbox that demonstrates every
//!    Markdown construct the editor round-trips, a `[[…]]` link back to the
//!    welcome note, and a short, honest note on where tags actually live.
//!
//! ## When it runs
//!
//! The gate is "this vault has **never held any node**": `SELECT COUNT(*) FROM
//! nodes` must be `0`. That count includes soft-deleted rows (they are still in
//! the trash table), so any vault that has ever been seeded or used answers
//! [`SeedOutcome::Skipped`] and opening it again is a no-op.
//!
//! Counting every row — not just live notes — is what makes deletion stick.
//! Deletion is a soft delete, so a user who removes both seeded notes still has
//! their rows in the trash; a `deleted = 0` gate would call that vault empty
//! again and re-create the pair on the next open. The trade-off is symmetric:
//! once the trash is emptied the vault is still "not new", so it is not seeded
//! again either — first-run content appears exactly once.
//!
//! Idempotency uses **only that emptiness check** rather than an extra
//! "seeded" marker:
//!
//! * there is no schema column or settings table for it, and inventing one for
//!   a one-shot tutorial would outlive the feature;
//! * a marker would have to survive a restore from export/import, while the
//!   note rows themselves already travel and are the state the user sees;
//! * the check is re-run under `BEGIN IMMEDIATE`, so two windows opening a
//!   fresh vault at the same time cannot both write the pair.
//!
//! ## Note shape
//!
//! Each note is created exactly like [`crate::note::create_note`] creates one:
//! a `nodes` row of type `note` at the root plus one `paragraph` block whose
//! content is the whole Markdown body. That is also how the editor saves a note
//! (`blocksToMarkdown` in the shell writes a single paragraph verbatim), so the
//! seeded body is the document the user opens, no conversion step hidden in
//! between. The bodies only use constructs covered by the shared
//! `fixtures/md` round-trip corpus: ATX headings, bullet/ordered/task lists,
//! block quotes, fenced code, GFM tables, inline emphasis/code/links, and
//! `[[wiki links]]`. No footnotes, raw HTML, or custom syntax.
//!
//! Tags: [`crate::tags`] stores tag assignments in the `tags` multiselect
//! attribute and on disk in frontmatter, not as an inline `#hashtag` rule the
//! editor understands. The tutorial therefore never presents `#tag` as a way to
//! create a tag: it says plainly that tags are created and filtered from the
//! right-hand “标签” panel and that `#文字` typed in a body is still just text.
//! Nothing is written into the tag index, so a brand-new vault's tag panel
//! stays empty until the user creates a tag there.

use rusqlite::{params, Connection};

use crate::db;
use crate::tree::TreeResult;

/// Title of the seeded welcome note.
pub const WELCOME_TITLE: &str = "欢迎使用 Z-Notes";

/// Title of the seeded, freely editable tutorial.
pub const TUTORIAL_TITLE: &str = "使用教程（随便改）";

/// Body of the welcome note, stored as one Markdown paragraph.
pub const WELCOME_BODY: &str = r#"# 欢迎使用 Z-Notes

Z-Notes 是一个本地优先的桌面笔记应用，帮你 **3 秒找到任何笔记**。

- 笔记数据默认只保存在这台电脑上，不需要联网。
- 内容以 Markdown 保存，可整库导出/导入。

## 常用快捷键

- `Ctrl+P`：快速切换笔记
- `Ctrl+Shift+P`：打开命令面板
- `Ctrl+Alt+L`：折叠 / 展开笔记列表
- `Ctrl+Alt+E`：折叠 / 展开编辑器
- `[[`：插入指向另一篇笔记的双链

## 新建与搜索

1. 按 `Ctrl+Shift+P` 打开命令面板，选择「新建笔记」。
2. 按 `Ctrl+P` 打开快速切换，输入标题片段就能搜索并打开笔记。

想动手试试，就打开「使用教程（随便改）」那篇笔记。
"#;

/// Body of the tutorial note, stored as one Markdown paragraph.
pub const TUTORIAL_BODY: &str = r#"# 使用教程（随便改）

这是一篇可以随便改的沙盒笔记。下面每种写法都能正常保存，重新打开也不会变形。

## 标题层级

一级标题用 `#`，二级标题用 `##`，最多支持到六级。标题会自动出现在右侧大纲里。

## 列表

- 无序列表
- 另一项
  - 嵌套一项

1. 有序列表第一项
2. 有序列表第二项

- [x] 已完成的任务
- [ ] 还没做的任务

## 引用

> 引用一段话。
> 引用可以写多行。

## 代码块

```js
function hello(name) {
  return "你好，" + name;
}
```

## 表格

| 语法 | 作用 |
| --- | --- |
| **粗体** | 加粗文字 |
| *斜体* | 倾斜文字 |

行内格式也可以直接写：**粗体**、*斜体*、`行内代码`，以及 [CommonMark 帮助](https://commonmark.org/help/)。

## 双链

用双方括号把笔记标题包起来就是一条双链，例如 [[欢迎使用 Z-Notes]]。打开链接可以直接跳到那篇笔记，右侧的「反向链接」里也能看到是哪篇笔记引用了这一篇。

## 标签

标签在右侧的「标签」面板里创建和筛选，和正文无关。直接在正文里敲 `#文字` 目前只会被当作普通文本，不会建出标签，也不会出现在标签面板里。

## 附件与搜索

- 把图片或文件拖进编辑器，或者直接粘贴，就会作为附件插入。
- 搜索：按 `Ctrl+P` 打开快速切换，输入标题片段就能找到笔记。

这篇笔记可以随便改，改坏了新建一篇即可。
"#;

/// What one [`seed_if_empty`] call did.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SeedOutcome {
    /// The vault had never held a node; both notes were written.
    Seeded {
        /// Node id of the welcome note.
        welcome_id: i64,
        /// Node id of the tutorial note.
        tutorial_id: i64,
    },
    /// The vault already held at least one node (live or in the trash);
    /// nothing was written.
    Skipped {
        /// How many nodes (`nodes` rows, soft-deleted included) were present.
        existing_notes: i64,
    },
}

/// Seed a vault that has never held a node with the welcome and tutorial notes.
///
/// The check and both inserts run in one `BEGIN IMMEDIATE` transaction, so a
/// concurrent first open either sees this call's notes or this call sees the
/// other's — never a half-written pair.
///
/// Ordering covers both views. The welcome note carries the smaller `sort`, so
/// the tree (ascending `sort`) shows it first. The tutorial is written first
/// and the welcome note second — and its `updated_at` is stamped strictly later
/// than the tutorial's — so the default "recently updated" list (descending
/// `updated_at`) shows the welcome note first too.
///
/// The seeded blocks are indexed after the commit so the tutorial's
/// `[[欢迎使用 Z-Notes]]` resolves immediately (backlinks and the graph see it
/// before the first edit). A reindex failure is ignored for the same reason
/// [`crate::note::save_note`] ignores one: the body is already committed and a
/// later save repairs the index.
pub fn seed_if_empty(conn: &Connection) -> TreeResult<SeedOutcome> {
    // Cheap read first: the common case on every later open is a non-empty
    // vault, which should not take the write lock at all.
    let existing = node_count(conn)?;
    if existing > 0 {
        return Ok(SeedOutcome::Skipped {
            existing_notes: existing,
        });
    }

    // N59: install the truncating FTS triggers before any body is written.
    // This helper opens its own transaction, so it must run before ours.
    crate::index::body::ensure_index_truncation(conn)?;

    let tx = db::begin_immediate_unchecked(conn)?;

    // Re-check under the write lock: another window may have seeded between
    // the read above and this transaction.
    let existing = node_count(&tx)?;
    if existing > 0 {
        return Ok(SeedOutcome::Skipped {
            existing_notes: existing,
        });
    }

    // Welcome gets the smaller `sort` (so it leads the tree), but the tutorial
    // is inserted first and the welcome note second, then its `updated_at` is
    // bumped past the tutorial's — so the default "recently updated" list also
    // leads with the welcome note.
    let welcome_sort = next_root_sort(&tx)?;
    let tutorial_id = insert_note(&tx, TUTORIAL_TITLE, TUTORIAL_BODY, welcome_sort + 1)?;
    let welcome_id = insert_note(&tx, WELCOME_TITLE, WELCOME_BODY, welcome_sort)?;
    // Guarantee a strictly newer `updated_at` on the welcome note even when both
    // inserts land in the same millisecond.
    tx.execute(
        "UPDATE nodes SET updated_at = CASE \
             WHEN strftime('%Y-%m-%dT%H:%M:%fZ', 'now') > \
                  (SELECT updated_at FROM nodes WHERE id = ?1) \
             THEN strftime('%Y-%m-%dT%H:%M:%fZ', 'now') \
             ELSE strftime('%Y-%m-%dT%H:%M:%fZ', \
                  (SELECT updated_at FROM nodes WHERE id = ?1), '+0.001 seconds') \
         END \
         WHERE id = ?2",
        params![tutorial_id, welcome_id],
    )?;
    tx.commit()?;

    // `create_note` does not index its first block, so do it here: the tutorial
    // and welcome are seeded fully populated, links included.
    for node_id in [welcome_id, tutorial_id] {
        for block in db::block::blocks_for_node(conn, node_id)? {
            let _ = crate::index::backlinks::reindex_block(conn, block.id, &block.content);
        }
    }

    Ok(SeedOutcome::Seeded {
        welcome_id,
        tutorial_id,
    })
}

/// Total number of `nodes` rows, soft-deleted included.
fn node_count(conn: &Connection) -> TreeResult<i64> {
    let count = conn.query_row("SELECT COUNT(*) FROM nodes", [], |row| row.get(0))?;
    Ok(count)
}

/// Next root `sort` value, mirroring `note::create_note`'s root ordering.
fn next_root_sort(conn: &Connection) -> TreeResult<i64> {
    let next = conn.query_row(
        "SELECT COALESCE(MAX(sort), -1) + 1 FROM nodes WHERE parent_id IS NULL",
        [],
        |row| row.get(0),
    )?;
    Ok(next)
}

/// Insert one root note plus its single Markdown paragraph block.
///
/// This is the body of [`crate::note::create_note`] without its nested
/// transaction: the seed writes both notes in one outer transaction instead.
fn insert_note(conn: &Connection, title: &str, body: &str, sort: i64) -> TreeResult<i64> {
    let node_uid = db::new_uid();
    let block_uid = db::new_uid();
    conn.execute(
        "INSERT INTO nodes (uid, parent_id, type, title, sort) \
         VALUES (?1, NULL, 'note', ?2, ?3)",
        params![node_uid, title, sort],
    )?;
    let node_id = conn.last_insert_rowid();
    conn.execute(
        "INSERT INTO blocks (uid, node_id, parent_block_id, type, sort, content, props) \
         VALUES (?1, ?2, NULL, 'paragraph', 0, ?3, '{}')",
        params![block_uid, node_id, body],
    )?;
    Ok(node_id)
}
