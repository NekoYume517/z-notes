/**
 * AppShell wiring contract for note types (node N84).
 *
 * The shell cannot be mounted in this setup (see `shell.test.ts`), so this file
 * pins the structural contract that links the four moving parts:
 *
 * * the real `NoteTypeMenu` is rendered in the editor header *and* in the
 *   whiteboard view's slim header;
 * * a menu choice reaches `handleNoteTypeChange`, which calls `set_note_type`
 *   through the seam (never the raw binding);
 * * the committed response rebuilds the editor document and reloads the tree
 *   and note list;
 * * a whiteboard type opens the whiteboard view automatically.
 */
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

const here = dirname(fileURLToPath(import.meta.url));
const shell = readFileSync(resolve(here, '../shell/AppShell.svelte'), 'utf8');

describe('AppShell note-type wiring', () => {
  it('renders the real menu in the editor header and the whiteboard header', () => {
    expect(shell).toContain("import NoteTypeMenu from '../notetypes/NoteTypeMenu.svelte'");
    expect(shell).toContain('{#snippet noteTypeControl()}');
    expect(shell).toContain('<NoteTypeMenu');
    expect(shell).toContain('type={noteType}');
    expect(shell).toContain('blocks={activeNote.blocks}');
    expect(shell).toContain('onchange={(to, warning) => void handleNoteTypeChange(to, warning)}');
    // Rendered in the editor toolbar.
    expect(shell).toContain('{@render noteTypeControl()}');
    // Rendered above the canvas too, so the type stays switchable there.
    expect(shell).toContain('class="whiteboard-header" role="toolbar" aria-label="笔记类型"');
    expect(shell).toContain('class="whiteboard-stage"');
  });

  it('reads the stored type when a note opens', () => {
    expect(shell).toContain('const noteTypeApi = createNoteTypeApi()');
    expect(shell).toContain('noteTypeApi.getNoteType(path, noteId)');
    expect(shell).toContain("noteType = $state<NoteType>('text')");
  });

  it('switches through set_note_type and refreshes blocks and the list', () => {
    expect(shell).toContain('noteTypeApi.setNoteType(path, noteId, to)');
    // The committed body is adopted and the editor document rebuilt.
    expect(shell).toContain('notes.activeNote = result.note');
    expect(shell).toContain('await loadNoteDocument(result.note, { type: result.to })');
    // Both panes refresh after the switch (updated_at ordering).
    expect(shell).toContain('notes.refreshTree(), notes.reloadNotes()');
    // Pending edits are flushed before the backend migrates the stored blocks.
    expect(shell).toContain('await autosave.flush()');
    expect(shell).toContain('exitSourceModeIfNeeded()');
  });

  it('opens the whiteboard view for a whiteboard type', () => {
    // Auto-open on load…
    expect(shell).toContain("if (noteType === 'whiteboard') {");
    expect(shell).toContain("viewMode = 'whiteboard'");
    // …and after a switch to the whiteboard type.
    expect(shell).toContain("if (result.to === 'whiteboard') {");
    expect(shell).toContain('void ensureWhiteboard()');
  });

  it('surfaces the lossy-switch warning returned by the command', () => {
    expect(shell).toContain('result.warnings[0]?.message');
    expect(shell).toContain('setNotice(message)');
  });
});