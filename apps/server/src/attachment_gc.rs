//! Attachment reference tracking and 30-day retention sweep.
//!
//! Account attachments live in `vault_attachments` (one row per
//! `(user_id, name)` reference) and share global content-addressed bytes in
//! `vault_attachment_blobs` (keyed by `(hash, size)`, stored once per server
//! across every account and note).
//!
//! ## What keeps an attachment alive
//!
//! A row is **referenced** while either of these sources mentions
//! `assets/<name>`:
//!
//! * a note in the account's current vault snapshot (all notes present in the
//!   snapshot are scanned, including any soft-deleted entries a client carries
//!   in the snapshot — the server never drops a note from the scan because of
//!   its state);
//! * a live (not revoked, not expired) share document owned by the account.
//!
//! Attachment bytes that are only linked from a deleted-or-edited note's
//! *history version* are **not** counted as a live reference: once a file has
//! been removed from every note and live share, its 30-day deletion clock
//! starts even if an older history entry still mentions the path.
//!
//! ## Retention rule
//!
//! * Whenever a snapshot / document write removes the last reference, the row
//!   records `referenced = 0` and `last_referenced_at = now` (start of the
//!   grace window). Re-adding the reference marks it `referenced = 1` again and
//!   cancels the deletion.
//! * A sweep deletes attachment rows that stayed unreferenced for at least the
//!   retention window (default [`ATTACHMENT_RETENTION_SECS`], 30 days).
//! * A global blob is deleted only when **no** account's attachment row
//!   references it anymore and its own `last_referenced_at` is also older than
//!   the window. Two accounts sharing one payload therefore keep the bytes as
//!   long as either side still uses it.

use std::collections::HashSet;
use std::sync::Arc;
use std::time::Duration;

use serde::Serialize;

use crate::attachments::markdown_references_attachment;
use crate::store::VaultAttachmentReference;
use crate::vault::VaultSnapshot;
use crate::AppState;

/// Default unreferenced retention window: 30 days.
pub const ATTACHMENT_RETENTION_SECS: i64 = 30 * 24 * 60 * 60;
/// Background sweep cadence (also runs once on startup).
pub const ATTACHMENT_SWEEP_INTERVAL_SECS: u64 = 60 * 60;

/// Outcome of one retention sweep.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize)]
pub struct AttachmentSweepReport {
    /// Attachment rows deleted after the retention window.
    pub removed_attachments: usize,
    /// Global blob rows deleted because no attachment row uses them anymore.
    pub removed_blobs: usize,
    /// Attachment rows whose latest reconciliation left them unreferenced
    /// (including rows still inside the grace window).
    pub unreferenced_attachments: usize,
}

/// Add every candidate name referenced by `text` to `out`.
fn scan_references(text: &str, candidates: &HashSet<String>, out: &mut HashSet<String>) {
    if !text.contains("assets/") {
        return;
    }
    for name in candidates {
        if !out.contains(name) && markdown_references_attachment(text, name) {
            out.insert(name.clone());
        }
    }
}

/// Snapshot Markdown bodies of one account (all notes in the snapshot).
fn snapshot_markdowns(state: &AppState, user_id: &str) -> Result<Vec<String>, String> {
    let Some((_version, text, _updated)) = state
        .store
        .get_vault_snapshot(user_id)
        .map_err(|error| error.to_string())?
    else {
        return Ok(Vec::new());
    };
    match serde_json::from_str::<VaultSnapshot>(&text) {
        Ok(snapshot) => Ok(snapshot
            .notes
            .into_iter()
            .map(|note| note.markdown)
            .filter(|markdown| markdown.contains("assets/"))
            .collect()),
        Err(_) => Ok(Vec::new()),
    }
}

/// Shared tail of both reconciliation entry points: consult live share
/// documents only if the snapshot left something unreferenced, then apply
/// state transitions (writing only when something changed).
fn finish_reconcile(
    state: &AppState,
    user_id: &str,
    rows: &[VaultAttachmentReference],
    candidates: HashSet<String>,
    mut referenced: HashSet<String>,
    now: i64,
) -> Result<usize, String> {
    // Only touch live share documents when the snapshot alone leaves some
    // attachment unreferenced (normal editing stays cheap).
    if referenced.len() < candidates.len() {
        let mut remaining: HashSet<String> = candidates
            .difference(&referenced)
            .cloned()
            .collect();
        let share_docs = state
            .store
            .list_live_share_docs(now)
            .map_err(|error| error.to_string())?;
        for (owner, doc_id) in share_docs {
            if owner != user_id || remaining.is_empty() {
                continue;
            }
            if let Ok(text) = state.doc_text_as(None, &doc_id) {
                scan_references(&text, &remaining, &mut referenced);
                remaining.retain(|name| !referenced.contains(name));
            }
        }
    }

    let mut unreferenced_count = 0usize;
    for row in rows {
        apply_reference(state, user_id, row, referenced.contains(&row.name), now)?;
        if !referenced.contains(&row.name) {
            unreferenced_count += 1;
        }
    }
    Ok(unreferenced_count)
}

/// Recompute which of one account's attachment rows are referenced and update
/// their reference state. `now` is Unix seconds (tests inject it directly).
///
/// Transitions only write the row when the state changes (or when a legacy row
/// still has `last_referenced_at = 0`), so repeated reconciliations while
/// typing do not churn the database.
pub fn reconcile_user_references(
    state: &AppState,
    user_id: &str,
    now: i64,
) -> Result<usize, String> {
    let rows = state
        .store
        .list_vault_attachment_refs_for_user(user_id)
        .map_err(|error| error.to_string())?;
    if rows.is_empty() {
        return Ok(0);
    }
    let candidates: HashSet<String> = rows.iter().map(|row| row.name.clone()).collect();
    let mut referenced: HashSet<String> = HashSet::new();

    for markdown in snapshot_markdowns(state, user_id)? {
        scan_references(&markdown, &candidates, &mut referenced);
    }
    finish_reconcile(state, user_id, &rows, candidates, referenced, now)
}

/// Like [`reconcile_user_references`] but takes the snapshot that was just
/// written in memory. Snapshot / realtime-text save paths call this so a
/// note-text edit does not re-read and re-parse the whole snapshot JSON.
pub(crate) fn reconcile_after_snapshot_write(
    state: &AppState,
    user_id: &str,
    snapshot: &VaultSnapshot,
    now: i64,
) -> Result<usize, String> {
    let rows = state
        .store
        .list_vault_attachment_refs_for_user(user_id)
        .map_err(|error| error.to_string())?;
    if rows.is_empty() {
        return Ok(0);
    }
    let candidates: HashSet<String> = rows.iter().map(|row| row.name.clone()).collect();
    let mut referenced: HashSet<String> = HashSet::new();
    for note in &snapshot.notes {
        scan_references(&note.markdown, &candidates, &mut referenced);
    }
    finish_reconcile(state, user_id, &rows, candidates, referenced, now)
}

fn apply_reference(
    state: &AppState,
    user_id: &str,
    row: &VaultAttachmentReference,
    is_referenced: bool,
    now: i64,
) -> Result<(), String> {
    if is_referenced {
        if !row.referenced || row.last_referenced_at == 0 {
            state
                .store
                .set_vault_attachment_reference(user_id, &row.name, true, now)
                .map_err(|error| error.to_string())?;
            state
                .store
                .touch_vault_attachment_blob(&row.hash, row.size, now)
                .map_err(|error| error.to_string())?;
        }
    } else if row.referenced || row.last_referenced_at == 0 {
        // Reference lost: start the 30-day grace window now. Touching the blob
        // keeps its clock aligned with the last row using it.
        state
            .store
            .set_vault_attachment_reference(user_id, &row.name, false, now)
            .map_err(|error| error.to_string())?;
        state
            .store
            .touch_vault_attachment_blob(&row.hash, row.size, now)
            .map_err(|error| error.to_string())?;
    }
    Ok(())
}

/// Reconcile every account that currently owns attachment rows.
pub fn reconcile_all_references(state: &AppState, now: i64) -> Result<usize, String> {
    let users = state
        .store
        .list_vault_attachment_users()
        .map_err(|error| error.to_string())?;
    let mut unreferenced = 0usize;
    for user_id in users {
        unreferenced += reconcile_user_references(state, &user_id, now)?;
    }
    Ok(unreferenced)
}

/// Reconcile references and delete attachment rows / global blobs that have
/// been unreferenced for at least `retention_secs`.
///
/// `now` and `retention_secs` are explicit so tests can inject time and a short
/// retention window; production uses `now_unix()` and
/// [`ATTACHMENT_RETENTION_SECS`].
pub fn sweep_attachments(
    state: &AppState,
    now: i64,
    retention_secs: i64,
) -> Result<AttachmentSweepReport, String> {
    let unreferenced_attachments = reconcile_all_references(state, now)?;
    let cutoff = now.saturating_sub(retention_secs.max(0));
    let removed = state
        .store
        .cleanup_vault_attachments(cutoff)
        .map_err(|error| error.to_string())?;
    Ok(AttachmentSweepReport {
        removed_attachments: removed.removed_attachments,
        removed_blobs: removed.removed_blobs,
        unreferenced_attachments,
    })
}

/// Production sweep: default 30-day retention against the real clock.
pub fn run_retention_sweep(state: &AppState) -> Result<AttachmentSweepReport, String> {
    sweep_attachments(state, crate::store::now_unix(), ATTACHMENT_RETENTION_SECS)
}

/// Spawn the background retention sweeper (runs immediately once and then
/// hourly). Safe to call outside a Tokio runtime (no-op).
pub fn spawn_sweeper(state: Arc<AppState>) {
    let Ok(handle) = tokio::runtime::Handle::try_current() else {
        return;
    };
    handle.spawn(async move {
        let mut ticker =
            tokio::time::interval(Duration::from_secs(ATTACHMENT_SWEEP_INTERVAL_SECS));
        ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            ticker.tick().await;
            let state_for_task = Arc::clone(&state);
            let result = tokio::task::spawn_blocking(move || {
                run_retention_sweep(&state_for_task)
            })
            .await;
            match result {
                Ok(Ok(report))
                    if report.removed_attachments > 0 || report.removed_blobs > 0 =>
                {
                    tracing::info!(
                        removed_attachments = report.removed_attachments,
                        removed_blobs = report.removed_blobs,
                        "attachment retention sweep removed unreferenced data"
                    );
                }
                Ok(Ok(_)) => {}
                Ok(Err(error)) => tracing::warn!(error = %error, "attachment retention sweep failed"),
                Err(error) => tracing::warn!(error = %error, "attachment retention task failed"),
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn scan_references_respects_asset_boundaries() {
        let candidates: HashSet<String> = ["pic-abc.png".to_string(), "doc.pdf".to_string()]
            .into_iter()
            .collect();
        let mut found = HashSet::new();
        scan_references(
            "![x](assets/pic-abc.png#znotes-w=300)\n\n[myassets/pic-abc.png2]",
            &candidates,
            &mut found,
        );
        assert!(found.contains("pic-abc.png"));
        assert!(!found.contains("doc.pdf"));
        let mut found = HashSet::new();
        scan_references("plain text without images", &candidates, &mut found);
        assert!(found.is_empty());
    }
}
