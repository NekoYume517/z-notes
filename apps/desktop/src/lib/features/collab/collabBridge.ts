/**
 * Host bridge for collaboration document updates (N86).
 *
 * The webview receives a peer's `yrs` update bytes inside a
 * `CollabMessage::Sync` frame, but only Rust holds the document registry that
 * can merge them. This module is the single seam between the two:
 * `applyRemoteUpdate` hands the bytes to `collab_apply_update`, which runs the
 * same pipeline the sync supervisor uses for a `/sync` update, persists the
 * merged note body and emits `sync:doc-update` so the shell re-reads the note.
 *
 * Kept separate from the editor so a DOM test (or a preview) can inject a fake
 * bridge instead of a Tauri host.
 */

import { commands, type CollabApplyDto } from '../../ipc/bindings';

/** What the editor needs from the host. */
export interface CollabHostBridge {
  /**
   * Apply one peer document update.
   *
   * Resolves with whether the merged text changed; a duplicate or replayed
   * update is a no-op (`changed: false`) and needs no refresh.
   */
  applyRemoteUpdate(docId: string, update: Uint8Array): Promise<CollabApplyDto>;
}

/** The real bridge: Tauri IPC into the Rust sync pipeline. */
export const tauriCollabBridge: CollabHostBridge = {
  async applyRemoteUpdate(docId: string, update: Uint8Array): Promise<CollabApplyDto> {
    const envelope = await commands.collabApplyUpdate(docId, Array.from(update));
    if (envelope.status === 'error') {
      throw new Error(envelope.error.message);
    }
    return envelope.data;
  },
};