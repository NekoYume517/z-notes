/**
 * AppShell share entry wiring (node N85).
 *
 * The full shell cannot be mounted in this setup (it boots a Tauri vault and
 * imports the window APIs), so this file pins the two things that would
 * regress silently:
 *
 * * the availability rule — sharing is only offered once a sync server is
 *   connected, and the disabled entry carries an actionable reason;
 * * the structural wiring — one `ShareButton` in the editor header and the
 *   whiteboard header, fed the open note's doc id and the connected server.
 *
 * The entry itself (open → generate → copy, permission switch) is exercised
 * against the real components in `../share/SharePanel.dom.test.ts`.
 */
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import { shareEntryAvailability } from './AppShell.svelte';

function readShellSource(): string {
  const relativePath = 'src/lib/features/shell/AppShell.svelte';
  const base = [process.cwd(), resolve(process.cwd(), 'apps/desktop')].find((candidate) =>
    existsSync(resolve(candidate, relativePath)),
  );
  if (!base) {
    throw new Error('Could not locate AppShell.svelte for markup assertions');
  }
  return readFileSync(resolve(base, relativePath), 'utf8');
}

const APP_SHELL_SOURCE = readShellSource();

function cssRuleBody(source: string, selector: RegExp): string {
  const match = source.match(new RegExp(`${selector.source}[^{]*\\{([^}]*)\\}`));
  if (!match) {
    throw new Error(`Could not find CSS rule matching ${selector}`);
  }
  return match[1];
}

describe('shareEntryAvailability', () => {
  it('keeps the entry unavailable until a server address is known', () => {
    const beforeStatus = shareEntryAvailability(null);
    expect(beforeStatus.available).toBe(false);
    expect(beforeStatus.serverUrl).toBe('');
    expect(beforeStatus.reason).toContain('连接同步服务器');

    const noServer = shareEntryAvailability({ phase: 'idle', server_url: null });
    expect(noServer.available).toBe(false);
    expect(noServer.reason.length).toBeGreaterThan(0);
  });

  it('explains an offline server instead of opening a panel that cannot reach it', () => {
    const offline = shareEntryAvailability({
      phase: 'offline',
      server_url: 'wss://notes.example.com',
    });
    expect(offline.available).toBe(false);
    expect(offline.serverUrl).toBe('wss://notes.example.com');
    expect(offline.reason).toContain('离线');
  });

  it('offers sharing once the sync server is connected', () => {
    for (const phase of ['idle', 'syncing', 'connecting', 'error'] as const) {
      const ready = shareEntryAvailability({
        phase,
        server_url: 'wss://notes.example.com',
      });
      expect(ready.available).toBe(true);
      expect(ready.serverUrl).toBe('wss://notes.example.com');
      expect(ready.reason).toBe('');
    }
  });
});

describe('AppShell share entry wiring', () => {
  it('mounts the share entry in the editor toolbar and the whiteboard header', () => {
    expect(APP_SHELL_SOURCE).toContain("import ShareButton from '../share/ShareButton.svelte'");
    expect(APP_SHELL_SOURCE).toContain("import { docIdForNote } from '../share/shareModel'");
    expect(APP_SHELL_SOURCE).toContain('{#snippet shareControl()}');
    expect(APP_SHELL_SOURCE).toContain('<ShareButton');
    // One component definition, rendered by both headers.
    expect(APP_SHELL_SOURCE.match(/\{@render shareControl\(\)\}/g) ?? []).toHaveLength(2);
    const whiteboardHeader = APP_SHELL_SOURCE.split('class="whiteboard-header"')[1].split(
      '</div>',
    )[0];
    expect(whiteboardHeader).toContain('{@render noteTypeControl()}');
    expect(whiteboardHeader).toContain('{@render shareControl()}');
  });

  it('feeds the entry the open note, the connected server and the unavailable reason', () => {
    const snippet = APP_SHELL_SOURCE.split('{#snippet shareControl()}')[1].split('{/snippet}')[0];
    expect(snippet).toContain('docId={docIdForNote(activeNote.node.id)}');
    expect(snippet).toContain('noteTitle={activeNote.node.title || \'\'}');
    expect(snippet).toContain('serverUrl={shareAvailability.serverUrl}');
    expect(snippet).toContain('disabled={!shareAvailability.available}');
    expect(snippet).toContain('disabledReason={shareAvailability.reason}');
  });

  it('tracks the sync connection and never offers the entry without one', () => {
    expect(APP_SHELL_SOURCE).toContain('shareEntryAvailability(shareSyncStatus)');
    expect(APP_SHELL_SOURCE).toContain('await syncApi.status()');
    expect(APP_SHELL_SOURCE).toContain("listen<SyncStatusDto>('sync:status'");
    expect(APP_SHELL_SOURCE).toContain('unlistenSyncStatus?.()');
  });

  it('lets both headers wrap so the extra action cannot overflow a narrow pane', () => {
    expect(cssRuleBody(APP_SHELL_SOURCE, /\.editor-header\s/)).toContain('flex-wrap: wrap');
    expect(cssRuleBody(APP_SHELL_SOURCE, /\.whiteboard-header\s/)).toContain('flex-wrap: wrap');
    expect(cssRuleBody(APP_SHELL_SOURCE, /\.editor-title\s/)).toContain('min-width: 0');
  });
});