/**
 * Lightweight broadcast for "attachment files were downloaded/imported".
 *
 * When the live sync worker downloads attachments referenced by a note, the
 * Markdown does not change, so `applyRemoteDocument` sees an identical
 * document and skips folding. Media node views that already failed to load
 * (image / audio / video / PDF / embedded images) listen to this event to
 * retry loading their asset URL.
 */

type AttachmentsUpdatedListener = () => void;

const listeners = new Set<AttachmentsUpdatedListener>();

/** Subscribe to attachment refresh events; returns an unsubscribe function. */
export function onAttachmentsUpdated(listener: AttachmentsUpdatedListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Notify media node views that attachment files may now be available. */
export function emitAttachmentsUpdated(): void {
  for (const listener of Array.from(listeners)) {
    try {
      listener();
    } catch {
      // A single node view failing to retry must not block the rest.
    }
  }
}
