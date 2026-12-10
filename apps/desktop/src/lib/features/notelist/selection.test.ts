import { describe, expect, it } from 'vitest';

import type { NoteSummaryDto } from '../../ipc/bindings';
import {
  applyNoteClick,
  clearSelection,
  createSelection,
  noteIds,
  selectAllNotes,
  selectedInOrder,
  selectedNotes,
} from './selection';

function note(id: number, parentId: number | null = null): NoteSummaryDto {
  return {
    id,
    uid: `uid-${id}`,
    parent_id: parentId,
    title: `note-${id}`,
    sort: 0,
    created_at: '2024-01-01T00:00:00.000Z',
    updated_at: '2024-01-02T00:00:00.000Z',
  };
}

const notes = [note(10), note(20), note(30), note(40)];

describe('note-list multi-selection', () => {
  it('lists ids in list order', () => {
    expect(noteIds(notes)).toEqual([10, 20, 30, 40]);
  });

  it('Shift-click selects a range over the loaded notes', () => {
    let state = applyNoteClick(createSelection(), notes, 20, {});
    state = applyNoteClick(state, notes, 40, { shift: true });
    expect(selectedInOrder(noteIds(notes), state)).toEqual([20, 30, 40]);
    expect(selectedNotes(notes, state).map((n) => n.id)).toEqual([20, 30, 40]);
  });

  it('Ctrl-click toggles a note', () => {
    let state = applyNoteClick(createSelection(), notes, 10, { ctrl: true });
    state = applyNoteClick(state, notes, 30, { ctrl: true });
    expect(selectedNotes(notes, state).map((n) => n.id)).toEqual([10, 30]);
  });

  it('Ctrl+A selects the whole loaded page', () => {
    const state = selectAllNotes(notes);
    expect(selectedNotes(notes, state)).toHaveLength(4);
  });

  it('Esc clears the selection', () => {
    const state = clearSelection();
    expect(selectedNotes(notes, state)).toHaveLength(0);
  });
});
