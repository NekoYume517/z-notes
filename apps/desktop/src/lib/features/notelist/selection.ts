// Note-list selection facade over the shared multi-selection math (N22).
//
// The tree and the list use the same click contract; this module re-exports the
// generic helpers under list-flavoured names and adds the small note-specific
// projections the list needs. Keeping it here (next to `listSelection.ts`, which
// owns the keyboard cursor) lets the note-list tests import one module.

import type { NoteSummaryDto } from '../../ipc/bindings';
import {
  applyClick,
  clearSelection,
  createSelection,
  isSelected,
  pruneSelection,
  selectAll,
  selectOnly,
  selectedInOrder,
  selectionCount,
  toggleSelection,
  type ClickModifiers,
  type SelectionState,
} from '../explorer/selection';

export {
  applyClick,
  clearSelection,
  createSelection,
  isSelected,
  pruneSelection,
  selectAll,
  selectOnly,
  selectedInOrder,
  selectionCount,
  toggleSelection,
};
export type { ClickModifiers, SelectionState };

/** The ids of the notes currently rendered, in list order. */
export function noteIds(notes: readonly NoteSummaryDto[]): number[] {
  return notes.map((note) => note.id);
}

/** Resolve a note-row click into the next selection. */
export function applyNoteClick(
  state: SelectionState,
  notes: readonly NoteSummaryDto[],
  id: number,
  mods: ClickModifiers,
): SelectionState {
  return applyClick(state, noteIds(notes), id, mods);
}

/** Ctrl+A over the loaded page. */
export function selectAllNotes(notes: readonly NoteSummaryDto[]): SelectionState {
  return selectAll(noteIds(notes));
}

/** The selected note rows, in list order. */
export function selectedNotes(
  notes: readonly NoteSummaryDto[],
  state: SelectionState,
): NoteSummaryDto[] {
  return notes.filter((note) => state.selected.has(note.id));
}
