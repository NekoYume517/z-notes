// Pure helpers for 快速新建 reusing an existing blank quick note.
//
// Clicking the rail's 快速新建 repeatedly must not pile up empty notes: when
// the 默认 folder already holds a blank note titled 未命名笔记 whose body has
// no content, that note is opened again instead of creating another one.
// Ordinary "new note" entry points never use this reuse path.

import type { NoteBlockDto_Deserialize, NoteDto, TreeEntryDto } from '../../ipc/bindings';
import { DEFAULT_FOLDER_TITLE, findDefaultFolder } from './folders';

/** Title every quick-created note starts with. */
export const QUICK_NOTE_TITLE = '未命名笔记';

/**
 * Whether a note's blocks count as "nothing written yet".
 *
 * Only paragraphs (the initial empty block a new note starts with) are
 * allowed and every paragraph must be blank. Any other block kind — image,
 * attachment, table, code, list, … — makes the note non-blank even when its
 * text content is empty, so it is never reused.
 */
export function isBlankNoteBody(blocks: readonly Pick<NoteBlockDto_Deserialize, 'block_type' | 'content'>[]): boolean {
  if (blocks.length === 0) return true;
  return blocks.every(
    (block) => block.block_type === 'paragraph' && (block.content ?? '').trim() === '',
  );
}

/**
 * Candidate notes (newest first) that 快速新建 may reuse: live notes in the
 * 默认 folder whose title is still the default 未命名笔记.
 */
export function quickNoteCandidates(tree: readonly TreeEntryDto[]): TreeEntryDto[] {
  const folder = findDefaultFolder(tree);
  if (!folder) return [];
  return tree
    .filter(
      ({ node }) =>
        node.node_type === 'note' &&
        !node.deleted &&
        node.parent_id === folder.id &&
        node.title.trim() === QUICK_NOTE_TITLE,
    )
    .sort((a, b) => {
      const byTime = b.node.created_at.localeCompare(a.node.created_at);
      return byTime !== 0 ? byTime : b.node.id - a.node.id;
    });
}

/**
 * Find the most recent blank quick note that can be reopened, or null when a
 * new note must be created. `readNote` loads one note's blocks (candidates are
 * usually 0–2 rows, so reading them in turn is cheap).
 */
export async function findReusableQuickNote(
  tree: readonly TreeEntryDto[],
  readNote: (id: number) => Promise<NoteDto | null>,
): Promise<NoteDto | null> {
  for (const entry of quickNoteCandidates(tree)) {
    let note: NoteDto | null = null;
    try {
      note = await readNote(entry.node.id);
    } catch {
      note = null;
    }
    if (note && isBlankNoteBody(note.blocks)) {
      return note;
    }
  }
  return null;
}

export { DEFAULT_FOLDER_TITLE };
