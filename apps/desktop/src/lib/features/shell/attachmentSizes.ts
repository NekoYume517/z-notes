/**
 * Resolve one note's attachment byte sizes from the vault database.
 *
 * Attachment Markdown deliberately does not store sizes (`[name](href "mime")`
 * has no size slot), so reopening a note yields attachment nodes with
 * `attrs.size === null`. The authoritative sizes live in the `attachments`
 * table; the shell loads them before mounting the editor and hands the
 * basename → size map down to the attachment node views. Any failure degrades
 * silently to an empty map — opening a note must never depend on this lookup,
 * and an unknown size is displayed without a fake `0 B`.
 */
import { attachmentManagerApi, type AttachmentManagerApi } from '../attachments/manager';
import {
  buildAttachmentSizeMap,
  type AttachmentSizeEntry,
  type AttachmentSizeMap,
} from '../editor/attachment';

/** Largest page the backend accepts (`MAX_ATTACHMENT_PAGE_SIZE`). */
export const ATTACHMENT_SIZE_PAGE_LIMIT = 1000;

/** Safety bound on pagination: 50 × 1000 rows is far beyond any real note. */
export const MAX_ATTACHMENT_SIZE_PAGES = 50;

type AttachmentSizeApi = Pick<AttachmentManagerApi, 'listAttachments'>;

/**
 * Fetch every attachment row of `noteId` and return its basename → size map.
 *
 * Pages through the manager API until `has_more` is false; errors and missing
 * rows return `{}` so the editor can still open the note.
 */
export async function loadNoteAttachmentSizes(
  dbPath: string,
  noteId: number,
  api: AttachmentSizeApi = attachmentManagerApi,
): Promise<AttachmentSizeMap> {
  if (!dbPath || !Number.isFinite(noteId)) return {};
  try {
    const entries: AttachmentSizeEntry[] = [];
    let offset = 0;
    for (let page = 0; page < MAX_ATTACHMENT_SIZE_PAGES; page += 1) {
      const result = await api.listAttachments(dbPath, {
        nodeId: noteId,
        offset,
        limit: ATTACHMENT_SIZE_PAGE_LIMIT,
      });
      entries.push(...result.items);
      if (!result.has_more || result.items.length === 0) break;
      offset += result.items.length;
    }
    return buildAttachmentSizeMap(entries);
  } catch {
    return {};
  }
}
