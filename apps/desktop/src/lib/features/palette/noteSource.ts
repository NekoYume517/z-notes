/**
 * Note titles for the quick switcher (N20).
 *
 * The palette needs every title once, then filters locally on each keystroke.
 * Loading walks the cursor-paginated list page by page (newest first), caches
 * the result for the lifetime of the source, and stops at a hard cap so a
 * huge vault cannot stall the picker. The IPC surface is injected, so tests
 * supply a fake without a WebView.
 */

import type { NoteSummaryDto } from '../../ipc/bindings';
import { noteListApi, type NoteListApi } from '../notelist/listApi';

/** One note row in the switcher. */
export interface PaletteNote {
  id: number;
  title: string;
  updatedAt: string;
}

/** Lazily loads the note list once. */
export interface PaletteNoteSource {
  load(): Promise<PaletteNote[]>;
}

/** Rows requested per IPC page. */
export const PALETTE_NOTE_PAGE_SIZE = 200;
/** Hard cap on titles loaded for the switcher. */
export const PALETTE_NOTE_MAX = 1000;

/** Trimmed title with a readable placeholder for untitled notes. */
export function noteTitle(title: string, fallback = '无标题'): string {
  const trimmed = title.trim();
  return trimmed.length > 0 ? trimmed : fallback;
}

function toPaletteNote(note: NoteSummaryDto): PaletteNote {
  return {
    id: note.id,
    title: noteTitle(note.title),
    updatedAt: note.updated_at,
  };
}

/** Load every note title (newest first), up to `max`, page by page. */
export async function loadAllNotes(
  dbPath: string,
  api: NoteListApi = noteListApi,
  pageSize = PALETTE_NOTE_PAGE_SIZE,
  max = PALETTE_NOTE_MAX,
): Promise<PaletteNote[]> {
  const notes: PaletteNote[] = [];
  let cursor: { sort_value: string; id: number } | null = null;

  do {
    const page = await api.listNotes(dbPath, {
      filter: { sort: 'updated', desc: true },
      cursor,
      limit: pageSize,
    });
    notes.push(...page.items.map(toPaletteNote));
    if (page.items.length === 0) {
      break;
    }
    cursor = page.next_cursor ?? null;
  } while (cursor && notes.length < max);

  return notes.slice(0, max);
}

/** Build a cached source over a note-list API. */
export function createNoteSource(
  dbPath: string,
  api: NoteListApi = noteListApi,
): PaletteNoteSource {
  let cached: Promise<PaletteNote[]> | null = null;
  return {
    load() {
      cached ??= loadAllNotes(dbPath, api);
      return cached;
    },
  };
}