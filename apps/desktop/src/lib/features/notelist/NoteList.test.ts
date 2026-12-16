/**
 * NoteList accessibility + keyboard contract (N43 rework).
 *
 * As elsewhere in this project, component tests pin structural contracts from
 * the component source (the Vitest setup cannot mount Svelte components). The
 * keyboard cursor math is covered behaviourally in `listSelection.test.ts`.
 */
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import type { NoteSummaryDto } from '../../ipc/bindings';
import { filterNotes, normalizeFilterIds, NotesStore } from '../../stores/notes';

const here = dirname(fileURLToPath(import.meta.url));
const source = readFileSync(resolve(here, 'NoteList.tsx'), 'utf8');

function summary(id: number, title = `note-${id}`): NoteSummaryDto {
  return {
    id,
    uid: `uid-${id}`,
    parent_id: null,
    title,
    sort: 0,
    created_at: '2024-01-01T00:00:00.000Z',
    updated_at: '2024-01-02T00:00:00.000Z',
  };
}

describe('NoteList list semantics', () => {
  it('renders a listbox with a labelled, focusable container', () => {
    expect(source).toContain('role="listbox"');
    expect(source).toContain('aria-label="笔记列表"');
    expect(source).toContain('tabIndex={0}');
    expect(source).toContain('onKeyDown={handleListKeydown}');
  });

  it('marks every row as an option with its selected state', () => {
    expect(source).toContain('role="option"');
    expect(source).toContain('aria-selected={rowSelected(note.id)}');
    expect(source).toContain('aria-activedescendant=');
    expect(source).toContain('note-option-');
  });

  it('moves the cursor with the arrow keys over the loaded page', () => {
    expect(source).toContain('navigationKey(event.key)');
    expect(source).toContain('nextSelectedIndex(current, listNotes.length, key)');
    expect(source).toContain('scrollRowIntoView(next)');
  });

  it('never points aria-activedescendant at an unrendered row', () => {
    expect(source).toContain('const activeDescendant');
    expect(source).toContain('index < win.start || index >= win.end');
    // Selection changes scroll the row into the mounted window.
    expect(source).toContain('useLayoutEffect(');
    expect(source).toContain('scrollRowIntoView(index)');
  });

  it('keeps the rename/delete actions outside the option role', () => {
    const option = source.split('role="option"')[1].split('</button>')[0];
    expect(option).not.toContain('renameNote');
    expect(option).not.toContain('deleteNote');
  });
});

/* --------------------------------------------------------------------------
 * N75 rework — the tag cross-filter must actually narrow the rendered rows.
 * ---------------------------------------------------------------------- */

describe('NoteList tag filtering', () => {
  it('filters the loaded page by the store filter set and keeps load-more', () => {
    expect(source).toContain('store.filteredNotes');
    expect(source).toContain('const listNotes = useMemo(() => store.filteredNotes');
    // The virtual window and the row slice run over the filtered list, not the
    // raw store page.
    expect(source).toContain('itemCount: listNotes.length');
    expect(source).toContain('listNotes.slice(win.start, win.end)');
    // "Load more" still works: scroll triggers it and an explicit button covers
    // the filtered-shorter-than-viewport case.
    expect(source).toContain('store.loadMore()');
    expect(source).toContain('加载更多');
  });

  it('explains the filtered count instead of hiding rows silently', () => {
    expect(source).toContain('store.filterActive');
    expect(source).toContain('已加载 {store.notes.length} 条中 {listNotes.length} 条匹配');
    expect(source).toContain("store.filterActive ? '没有匹配此标签的笔记' : '暂无笔记'");
  });
});

describe('normalizeFilterIds / filterNotes (pure)', () => {
  it('treats null, undefined and empty collections as "no filter"', () => {
    expect(normalizeFilterIds(null)).toBeNull();
    expect(normalizeFilterIds(undefined)).toBeNull();
    expect(normalizeFilterIds([])).toBeNull();
    expect(normalizeFilterIds(new Set<number>())).toBeNull();
  });

  it('builds a membership set from an id list', () => {
    const set = normalizeFilterIds([2, 3, 3]);
    expect(set).not.toBeNull();
    expect([...(set as Set<number>)].sort()).toEqual([2, 3]);
  });

  it('returns the same array reference when unfiltered', () => {
    const notes = [summary(1), summary(2)];
    expect(filterNotes(notes, null)).toBe(notes);
  });

  it('keeps only matching loaded rows and drops the rest', () => {
    const notes = [summary(2), summary(3), summary(5)];
    expect(filterNotes(notes, new Set([3, 5])).map((n) => n.id)).toEqual([3, 5]);
    expect(filterNotes(notes, new Set([99]))).toEqual([]);
  });
});

describe('NotesStore filter state', () => {
  it('sets and clears the filter, normalizing empty to null', () => {
    const store = new NotesStore();
    expect(store.filterNoteIds).toBeNull();
    expect(store.filterActive).toBe(false);

    store.setFilterNoteIds([2, 3]);
    expect(store.filterActive).toBe(true);
    expect(store.filterNoteIds?.has(3)).toBe(true);

    store.setFilterNoteIds([]);
    expect(store.filterNoteIds).toBeNull();
    expect(store.filterActive).toBe(false);

    store.setFilterNoteIds([2]);
    store.setFilterNoteIds(null);
    expect(store.filterNoteIds).toBeNull();
  });

  it('exposes filteredNotes over the loaded page and nothing when cleared', () => {
    const store = new NotesStore();
    store.notes = [summary(1), summary(2), summary(3)];

    store.setFilterNoteIds([1, 3]);
    expect(store.filteredNotes.map((n) => n.id)).toEqual([1, 3]);

    store.setFilterNoteIds(null);
    expect(store.filteredNotes.map((n) => n.id)).toEqual([1, 2, 3]);
  });
});

/* --------------------------------------------------------------------------
 * N22 — multi-select, context menu and drag reorder wiring.
 * ---------------------------------------------------------------------- */

describe('NoteList multi-select / menu / drag wiring', () => {
  it('applies modifier-click selection over the loaded page', () => {
    expect(source).toContain('applyNoteClick(selection, listNotes, note.id, mods)');
    expect(source).toContain('aria-multiselectable="true"');
    expect(source).toContain('rowSelected(note.id)');
  });

  it('supports Ctrl+A and Esc in the listbox', () => {
    expect(source).toContain("event.key.toLowerCase() === 'a'");
    expect(source).toContain('selectAllNotes(listNotes)');
    expect(source).toContain("event.key === 'Escape'");
    expect(source).toContain('clearSelection()');
  });

  it('renders a batch toolbar for a multi-row selection', () => {
    expect(source).toContain('selectionCount(selection) >= 2');
    expect(source).toContain('role="toolbar"');
    expect(source).toContain('加标签');
  });

  it('opens the context menu and reorders on drop', () => {
    expect(source).toContain("import ContextMenu from '../../components/ContextMenu'");
    expect(source).toContain('openMenu(note, event)');
    expect(source).toContain('planReorder(');
    expect(source).toContain('onDragStart');
    expect(source).toContain('onDrop');
  });

  it('opens the context menu from the whole row, not only the item button', () => {
    expect(source).toMatch(/<div className="row"[\s\S]*?onContextMenu=/);
    expect(source).toContain("closest('input')");
  });

  it('renames in place on double-click, F2 and the menu without a prompt', () => {
    expect(source).toContain("import InlineRename from '../../components/InlineRename'");
    expect(source).toContain('onDoubleClick={');
    expect(source).toContain('startRename(note)');
    expect(source).toContain("event.key === 'F2'");
    expect(source).toContain('store.renameNode(note.id, title)');
    expect(source).not.toContain("title: '重命名笔记'");
  });

  it('keeps the batch delete button in the danger colour', () => {
    const css = readFileSync(resolve(here, 'NoteList.css'), 'utf8');
    expect(source).toContain('className="danger"');
    expect(css).toContain('var(--color-danger)');
  });

  it('prunes the selection when the visible page changes', () => {
    // Filter/page changes narrow the visible ids; ids that dropped out must not
    // linger in the selection (otherwise the batch count overstates and batch
    // delete/move would touch hidden rows).
    expect(source).toContain(
      'const selectedVisible = useMemo(() => selectedInOrder(listIds, selection)',
    );
    expect(source).toContain('setSelection(current => pruneSelection(current, listIds))');
    // Batch actions and the menu both act on the visible selection only.
    expect(source).toContain('moveIds(selectedVisible)');
    expect(source).toContain('deleteIds(selectedVisible, point)');
  });

  it('asks for delete confirmation in a cursor-anchored popover with the trash wording', () => {
    expect(source).not.toContain('window.confirm');
    expect(source).not.toContain('移入回收站？');
    expect(source).toContain('askConfirmAt(');
    expect(source).toContain('buildDeleteConfirm');
    expect(source).toContain("kind: 'note'");
    expect(source).toContain("{ kind: 'notes' as const, count: ids.length }");
    expect(source).toContain('const anchor = menu ? { x: menu.x, y: menu.y } : undefined;');
    expect(source).toContain('return deleteIds(ids, anchor);');
  });
});
