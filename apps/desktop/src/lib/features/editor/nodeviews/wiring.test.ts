/**
 * N45 wiring contract — source assertions.
 *
 * The project's component tests (shell, palette) assert structural contracts by
 * reading the component source rather than mounting Svelte. This file does the
 * same for the attachment wiring, which spans Svelte, Tauri config and the
 * capability manifest — none of which a jsdom unit test can execute:
 *
 * * the editor binds ProseMirror paste/drop and the native `tauri://drag-drop`
 *   event to the import entry points;
 * * the asset protocol is enabled with a vault-scoped (not wildcard) scope;
 * * the capability grants exactly the event-listening permission it needs.
 */
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

const here = dirname(fileURLToPath(import.meta.url));
const desktopRoot = resolve(here, '../../../../..');
const tauriRoot = resolve(desktopRoot, 'src-tauri');

function read(path: string): string {
  return readFileSync(path, 'utf8');
}

const editorSource = [
  read(resolve(here, '../Editor.tsx')),
  read(resolve(here, '../EditorOverlays.tsx')),
  read(resolve(here, '../editorAttachments.ts')),
].join('\n');

describe('editor event wiring', () => {
  it('binds paste and drop to the import pipeline', () => {
    expect(editorSource).toMatch(/handlePaste/);
    expect(editorSource).toMatch(/handleDrop/);
    expect(editorSource).toMatch(/pasteIntent\(event\.clipboardData\)/);
    expect(editorSource).toMatch(/dropIntent\(event\.dataTransfer/);
    expect(editorSource).toMatch(/importFilesWithNotice\(/);
    expect(editorSource).toMatch(/importPathsWithNotice\(/);
  });

  it('listens for native drag/drop and hit-tests the editor surface', () => {
    expect(editorSource).toMatch(/tauriEvents\.dragDrop/);
    expect(editorSource).toMatch(/isPointInsideRect\(/);
    expect(editorSource).toMatch(/getBoundingClientRect\(\)/);
  });

  it('renders a visible notice instead of swallowing import failures', () => {
    // Transient editor feedback is routed to the global bottom-left toast now.
    expect(editorSource).toMatch(/showToast\(/);
    expect(editorSource).not.toMatch(/znote-notice/);
    expect(editorSource).toMatch(/noticeForResults|importFilesWithNotice/);
    expect(editorSource).toMatch(/showNotice/);
  });

  it('installs asset-aware node views', () => {
    expect(editorSource).toMatch(/createNodeViews\(\{\s*resolveAsset/);
    expect(editorSource).toMatch(/createAssetResolver\(dbPath/);
  });

  it('opens the file picker from the toolbar instead of inserting an empty card', () => {
    expect(editorSource).toMatch(/pickAttachment/);
    expect(editorSource).not.toMatch(/filename: '附件'/);
  });
});

describe('asset protocol configuration', () => {
  const config = JSON.parse(read(resolve(tauriRoot, 'tauri.conf.json'))) as {
    app: {
      security: {
        csp: string;
        assetProtocol?: { enable?: boolean; scope?: unknown };
      };
    };
  };
  const security = config.app.security;

  it('enables the asset protocol', () => {
    expect(security.assetProtocol?.enable).toBe(true);
  });

  it('scopes the asset protocol to the vault, never to the whole filesystem', () => {
    const scope = security.assetProtocol?.scope;
    const patterns = Array.isArray(scope)
      ? scope
      : ((scope as { allow?: unknown } | undefined)?.allow as string[] | undefined);
    expect(Array.isArray(patterns)).toBe(true);
    expect(patterns!.length).toBeGreaterThan(0);
    // The out-of-the-box vault lives under the app-data dir; without it every
    // inline image/PDF preview 403s on a default install.
    expect(patterns).toContain('$APPDATA/vault/**');
    for (const pattern of patterns!) {
      // A bare `**`, `$HOME/**` or a drive root would expose the whole machine.
      expect(pattern).not.toMatch(/^\*\*$/);
      expect(pattern).not.toMatch(/^\$[A-Z]+\/\*\*$/);
      expect(pattern).not.toMatch(/^[A-Za-z]:[\\/]?\*\*$/);
      expect(pattern).not.toMatch(/(^|[^/\w])\*\*$/);
    }
  });

  it('allows asset URLs for images, media and PDF embedding in the CSP', () => {
    expect(security.csp).toMatch(/img-src[^;]*asset:/);
    expect(security.csp).toMatch(/media-src[^;]*asset:/);
    expect(security.csp).toMatch(/object-src[^;]*asset:/);
  });

  it('enables the tauri protocol-asset feature that the config requires', () => {
    const cargo = read(resolve(tauriRoot, 'Cargo.toml'));
    expect(cargo).toMatch(/tauri\s*=\s*\{[^}]*features\s*=\s*\[[^\]]*"protocol-asset"/);
  });
});

describe('attachment capability', () => {
  const capability = JSON.parse(read(resolve(tauriRoot, 'capabilities/attachments.json'))) as {
    windows: string[];
    permissions: string[];
  };

  it('targets the main window and grants only event listening', () => {
    expect(capability.windows).toEqual(['main']);
    expect(capability.permissions).toContain('core:event:allow-listen');
    for (const permission of capability.permissions) {
      expect(permission).toMatch(/^core:event:/);
    }
  });
});
