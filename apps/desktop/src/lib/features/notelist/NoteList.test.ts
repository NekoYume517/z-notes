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

const here = dirname(fileURLToPath(import.meta.url));
const source = readFileSync(resolve(here, 'NoteList.svelte'), 'utf8');

describe('NoteList list semantics', () => {
  it('renders a listbox with a labelled, focusable container', () => {
    expect(source).toContain('role="listbox"');
    expect(source).toContain('aria-label="笔记列表"');
    expect(source).toContain('tabindex="0"');
    expect(source).toContain('onkeydown={handleListKeydown}');
  });

  it('marks every row as an option with its selected state', () => {
    expect(source).toContain('role="option"');
    expect(source).toContain('aria-selected={store.selectedNoteId === note.id}');
    expect(source).toContain('aria-activedescendant=');
    expect(source).toContain('note-option-');
  });

  it('moves the cursor with the arrow keys over the loaded page', () => {
    expect(source).toContain('navigationKey(event.key)');
    expect(source).toContain('nextSelectedIndex(current, store.notes.length, key)');
    expect(source).toContain('scrollRowIntoView(next)');
  });

  it('never points aria-activedescendant at an unrendered row', () => {
    expect(source).toContain('const activeDescendant');
    expect(source).toContain('index < win.start || index >= win.end');
    // Selection changes scroll the row into the mounted window.
    expect(source).toContain('$effect(');
    expect(source).toContain('scrollRowIntoView(index)');
  });

  it('keeps the rename/delete actions outside the option role', () => {
    const option = source.split('role="option"')[1].split('</button>')[0];
    expect(option).not.toContain('renameNote');
    expect(option).not.toContain('deleteNote');
  });
});
