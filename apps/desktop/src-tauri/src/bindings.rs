//! Single source of truth for the commands exposed to the frontend.
//!
//! Both the running application (`lib.rs`) and the code-gen binary
//! (`bin/export_bindings.rs`) build the same [`Builder`], so the exported
//! TypeScript can never drift from what the app actually registers.

use tauri_specta::{collect_commands, Builder, ErrorHandlingMode};

/// Builds the shared tauri-specta [`Builder`].
///
/// Commands are collected from Tauri's own command metadata. `Result` error
/// handling makes every command resolve to
/// `{ status: "ok"; data } | { status: "error"; error: AppError }`, keeping the
/// unified [`crate::commands::AppError`] shape in the generated bindings.
pub fn builder() -> Builder<tauri::Wry> {
    Builder::<tauri::Wry>::new()
        .commands(collect_commands![
            crate::commands::ping::ping,
            crate::commands::tree::list_tree,
            crate::commands::tree::create_node,
            crate::commands::tree::rename_node,
            crate::commands::tree::move_node,
            crate::commands::tree::reorder_node,
            crate::commands::tree::delete_node,
            crate::commands::notetype::get_note_type,
            crate::commands::notetype::set_note_type,
            crate::commands::notes::create_note,
            crate::commands::notes::get_note,
            crate::commands::notes::save_note,
            crate::commands::notes::update_note_title,
            crate::commands::notes::list_notes,
            crate::commands::notes::note_directory,
            crate::commands::capture::capture_note,
            crate::commands::capture::open_daily_note,
            crate::commands::capture::hide_capture,
            crate::commands::list::list_notes_page,
            crate::commands::links::list_links,
            crate::commands::links::list_backlinks,
            crate::commands::links::list_unresolved_links,
            crate::commands::links::complete_links,
            crate::commands::links::retarget_links,
            crate::commands::views::list_views,
            crate::commands::views::create_view,
            crate::commands::views::update_view,
            crate::commands::views::delete_view,
            crate::commands::views::query_view,
            crate::commands::whiteboard::whiteboard_layout,
            crate::commands::whiteboard::save_whiteboard_cards,
            crate::commands::whiteboard::save_whiteboard_viewport,
            crate::commands::whiteboard::add_whiteboard_edge,
            crate::commands::whiteboard::remove_whiteboard_edge,
            crate::commands::whiteboard::prune_whiteboard_orphans,
            crate::commands::tags::list_tags,
            crate::commands::tags::create_tag,
            crate::commands::tags::rename_tag,
            crate::commands::tags::delete_tag,
            crate::commands::tags::assign_tag,
            crate::commands::tags::unassign_tag,
            crate::commands::tags::list_note_tags,
            crate::commands::tags::cross_filter_tags,
            crate::commands::export::export_tree_zip_or_dir,
            crate::commands::export::import_tree,
            crate::commands::export::cancel_transfer,
            crate::commands::ocr::ocr_attachment,
            crate::commands::attachments::import_attachment,
            crate::commands::attachments::import_attachment_binary,
            crate::commands::attachments::import_attachment_from_path,
            crate::commands::attachments::list_attachments,
            crate::commands::attachments::find_orphan_attachments,
            crate::commands::attachments::cleanup_orphans,
            crate::commands::attachments::list_duplicate_attachments,
            crate::commands::attachments::attachment_usage,
            crate::commands::write::write_note,
            crate::commands::write::save_draft,
            crate::commands::write::read_draft,
            crate::commands::write::discard_draft,
            crate::commands::write::list_drafts,
            crate::commands::search::search,
            crate::commands::sync::sync_connect,
            crate::commands::sync::sync_status,
            crate::commands::sync::sync_now,
            crate::commands::sync::sync_disconnect,
            crate::commands::sync::sync_apply_local_note,
            crate::commands::sync::sync_ensure_note_published,
            crate::commands::sync::sync_watch_doc,
            crate::commands::sync::sync_unwatch_doc,
            crate::commands::collab::collab_identity,
            crate::commands::collab::collab_apply_update,
            crate::commands::devices::account_info,
            crate::commands::devices::account_login,
            crate::commands::devices::account_logout,
            crate::commands::devices::list_devices,
            crate::commands::devices::revoke_device,
            crate::commands::devices::revoke_all_devices,
            crate::commands::devices::app_info,
            crate::commands::vault::open_vault,
            crate::commands::vault::open_external,
            crate::commands::trash::list_trash,
            crate::commands::trash::trash_node,
            crate::commands::trash::restore_trash,
            crate::commands::trash::purge_trash,
        ])
        .error_handling(ErrorHandlingMode::Result)
}
