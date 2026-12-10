//! Large-document read benchmark (N59).
//!
//! Measures what happens when a user opens a very large note:
//!
//!   * `get_note` — read the note row plus every block from SQLite
//!   * `blocks_for_node` — read only the block rows
//!
//! The numbers are printed, not asserted, because the budget depends on the
//! machine. Run explicitly:
//!
//! ```text
//! cargo test -p znotes-core --test bench_large_note -- --ignored --nocapture
//! ```
//!
//! Budgets under review (docs/ARCHITECTURE.md §大文档): a note above 1MB should
//! still open fast enough to show a "switch to source mode" prompt rather than
//! freezing the window.

use std::time::{Duration, Instant};

use rusqlite::Connection;
use znotes_core::db;
use znotes_core::note;

/// Deterministic pseudo-random text so every run builds the same document.
fn paragraph(index: usize) -> String {
    let cjk = index % 2 == 0;
    if cjk {
        format!(
            "第 {index} 段：本地优先的笔记应用把数据放在用户自己的磁盘上，离线也能完整使用。\
             搜索是核心能力，找到一条笔记的时间决定了它是否值得长期使用。"
        )
    } else {
        format!(
            "Paragraph {index}: a local-first notes app keeps every byte on the machine \
             that owns it, so search latency decides whether the habit survives."
        )
    }
}

/// Insert one note whose body is roughly `target_bytes` of Markdown.
fn seed_note(conn: &Connection, target_bytes: usize, blocks_per_note: usize) -> i64 {
    let note = note::create_note(conn, None, "大文档基准", Some("")).expect("create note");
    let note_id = note.node.id;

    let mut written = 0usize;
    let mut index = 0usize;
    let tx = conn.unchecked_transaction().expect("tx");
    while written < target_bytes && index < blocks_per_note {
        let body = paragraph(index);
        written += body.len();
        tx.execute(
            "INSERT INTO blocks (uid, node_id, parent_block_id, type, sort, content, props) \
             VALUES (?1, ?2, NULL, 'paragraph', ?3, ?4, '{}')",
            rusqlite::params![db::new_uid(), note_id, index as i64 + 1, body],
        )
        .expect("insert block");
        index += 1;
    }
    tx.commit().expect("commit");
    note_id
}

/// Run `f` a few times and print the distribution.
fn timed(label: &str, runs: usize, mut f: impl FnMut()) {
    f(); // warm-up
    let mut samples: Vec<Duration> = Vec::with_capacity(runs);
    for _ in 0..runs {
        let started = Instant::now();
        f();
        samples.push(started.elapsed());
    }
    samples.sort();
    let median = samples[samples.len() / 2];
    let p95 = samples[(samples.len() * 95) / 100];
    let max = samples[samples.len() - 1];
    println!(
        "{label:<28} 中位 {:>8.1?}  p95 {:>8.1?}  最大 {:>8.1?}",
        median, p95, max
    );
}

fn bench_size(bytes: usize) {
    let dir = tempfile::tempdir().expect("tempdir");
    let db_path = dir.path().join("index.db");
    let conn = db::open_db(&db_path).expect("open db");
    let note_id = seed_note(&conn, bytes, 80_000);

    let blocks = db::block::blocks_for_node(&conn, note_id).expect("blocks");
    let total: usize = blocks.iter().map(|block| block.content.len()).sum();
    println!(
        "\n=== 目标 {} KB：实际 {} KB / {} 块 ===",
        bytes / 1024,
        total / 1024,
        blocks.len()
    );

    timed("读取 get_note", 7, || {
        let note = note::get_note(&conn, note_id).expect("get note");
        assert_eq!(note.node.id, note_id);
    });
    timed("读取 blocks_for_node", 7, || {
        let rows = db::block::blocks_for_node(&conn, note_id).expect("blocks");
        assert_eq!(rows.len(), blocks.len());
    });
}

#[test]
#[ignore = "benchmark: run with --ignored --nocapture"]
fn bench_large_note_read() {
    bench_size(120 * 1024);
    bench_size(1024 * 1024);
    bench_size(5 * 1024 * 1024);
}
