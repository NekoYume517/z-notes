import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

function readSource(relativePath: string): string {
  const base = [process.cwd(), resolve(process.cwd(), 'apps/desktop')].find((candidate) =>
    existsSync(resolve(candidate, relativePath)),
  );
  if (!base) throw new Error(`Could not locate ${relativePath}`);
  return readFileSync(resolve(base, relativePath), 'utf8');
}

const SHELL = readSource('src/lib/features/shell/AppShell.tsx');
const NOTE_PRESENCE = readSource('src/lib/features/collab/notePresence.ts');

describe('AppShell note-location presence wiring', () => {
  it('starts one account-wide NotePresenceSession from the signed-in identity', () => {
    expect(SHELL).toContain(
      "import { NotePresenceSession, type NotePresencePeer } from '../collab/notePresence'",
    );
    expect(SHELL).toContain('function syncNotePresence(activeUid: string | null): void');
    expect(SHELL).toContain('const serverUrl = (identity?.server_url ?? \'\').trim();');
    expect(SHELL).toContain('const token = identity?.token ?? \'\';');
    expect(SHELL).toContain('new NotePresenceSession({ serverUrl, token })');
    expect(SHELL).toContain('session.setActiveNote(activeUid)');
    expect(SHELL).toContain('session.connect()');
    // Peers arrive through subscribe -> publish so the explorer re-renders.
    expect(SHELL).toContain('notePresencePeers = session.getPeers();');
    expect(SHELL).toContain('publish();');
    // Changing account / token replaces the watcher; sign-out & unmount dispose it.
    expect(SHELL).toContain('notePresenceSession?.dispose()');
    expect(SHELL).toContain('notePresenceUnsubscribe?.()');
    expect(SHELL).toContain('notePresenceKey = \'\';');
  });

  it('reports only the note actually visible in the active editor', () => {
    expect(SHELL).toContain('const presenceNoteUid =');
    expect(SHELL).toContain('editorVisible &&');
    expect(SHELL).toContain('showedNoteId === activeNote.node.id &&');
    expect(SHELL).toContain("activeNote.node.node_type === 'note'");
    expect(SHELL).toContain('useLayoutEffect(() => {\n      syncNotePresence(presenceNoteUid);\n    });');
  });

  it('passes the received peers to the explorer', () => {
    const explorer = SHELL.slice(SHELL.indexOf('<ExplorerTree'), SHELL.indexOf('/>', SHELL.indexOf('<ExplorerTree')));
    expect(explorer).toContain('store={notes}');
    expect(explorer).toContain('presence={notePresencePeers}');
  });

  it('keeps the watcher free of Tauri-only imports so the web build shares it', () => {
    expect(NOTE_PRESENCE).not.toContain('@tauri-apps');
    expect(NOTE_PRESENCE).not.toContain('bindings');
    expect(NOTE_PRESENCE).toContain("type: 'note-location'");
    expect(NOTE_PRESENCE).toContain("type: 'note-location-leave'");
    expect(NOTE_PRESENCE).toContain("case 'note-locations':");
    expect(NOTE_PRESENCE).toContain("case 'note-location':");
    expect(NOTE_PRESENCE).toContain("case 'note-location-leave':");
  });
});
