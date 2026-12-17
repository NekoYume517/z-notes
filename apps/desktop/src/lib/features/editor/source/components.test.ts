/**
 * Source-mode component contract tests (node N15 rework).
 *
 * The project's component tests assert structural contracts from the
 * component source rather than mounting Svelte (see `nodeviews/wiring.test.ts`).
 * Behavioural coverage for the actual conversion lives in `convert.test.ts`,
 * `session.test.ts` and `regressions.test.ts`; this file pins the wiring:
 *
 * * the toggle goes through `createSourceSession` — never a bare
 *   docToSourceMarkdown / sourceMarkdownToEditorDoc pair, which rebuilt the
 *   document on every switch and lost data the serializer cannot spell;
 * * the source surface is the CodeMirror-backed component, reached through the
 *   lazy runtime, with the original props contract unchanged;
 * * the toggle state and degradations are exposed to assistive technology.
 */
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

const here = dirname(fileURLToPath(import.meta.url));

function read(name: string): string {
  return readFileSync(resolve(here, name), 'utf8');
}

describe('SourceMode component', () => {
  const source = read('SourceMode.tsx');

  it('switches through the session, not a re-serialization on every toggle', () => {
    expect(source).toContain('createSourceSession');
    expect(source).toContain('session.enter(doc)');
    expect(source).toContain('session.update(next)');
    expect(source).toContain('session.exit(forceParse)');
    expect(source).not.toContain('docToSourceMarkdown(doc)');
    expect(source).not.toContain('sourceMarkdownToEditorDoc(markdown)');
  });

  it('reports the document the session hands back', () => {
    expect(source).toContain('onDocChange?.(result.doc)');
  });

  it('bridges debounced source edits to autosave without leaving source mode', () => {
    expect(source).toContain('onDraftChange?: (doc: PMNode) => void');
    expect(source).toContain('DRAFT_DEBOUNCE_MS');
    expect(source).toContain('session.preview()');
    // The bridge is a preview: the session is only exited by `exitSource`.
    const inputHandler = source.split('function handleInput')[1].split('function toggle')[0];
    expect(inputHandler).toContain('session.update(next)');
    expect(inputHandler).toContain('onDraftChange?.');
    expect(inputHandler).not.toContain('session.exit()');
    // The host can also save the raw draft verbatim while the source is open.
    expect(source).toContain('currentMarkdown(): string | null');
  });

  it('renders the source editor only in source mode', () => {
    expect(source).toContain('sourceMode ? <SourceEditor');
    expect(source).toContain(': rich ??');
  });

  it('exposes the toggle state to assistive technology', () => {
    expect(source).toContain('aria-pressed={sourceMode}');
    expect(source).toContain('role="toolbar"');
  });

  it('gates its own exit through the host before leaving source mode', () => {
    // The component's toolbar button is always rendered, so it must not call
    // `exitSource()` directly: the host has to save the raw draft first.
    expect(source).toContain('onBeforeExit?: () => boolean | Promise<boolean>');
    const toggleBody = source.split('async function toggle')[1].split('export function toggleSource')[0];
    expect(toggleBody).toContain('await requestExit()');
    const requestBody = source.split('async function requestExit')[1].split('async function toggle')[0];
    expect(requestBody).toContain('await confirmRichText()');
    expect(requestBody).toContain('await onBeforeExit?.()');
    expect(requestBody).toContain('exitSource(largeDoc !== null)');
    // Host-owned exits skip the gate; lifecycle path stays synchronous and
    // never parses a huge body (`exitSource(false)`).
    expect(source).toContain('exitSourceNow(): void');
    expect(source).toContain("if (session.mode === 'source') exitSource(false);");
  });

  it('works around a missing rich snippet instead of crashing', () => {
    expect(source).toContain('没有可显示的编辑器');
  });

  it('starts the session from the stored bytes and exposes the dirty flag (N73)', () => {
    expect(source).toContain('originalMarkdown');
    expect(source).toContain('session.enter(doc, originalMarkdown)');
    expect(source).toContain('sourceDirty(): boolean');
    expect(source).toContain('return session.dirty');
  });
});

describe('SourceEditor component', () => {
  const source = read('SourceEditor.tsx');

  it('keeps the original props contract for N43', () => {
    expect(source).toContain('value: string');
    expect(source).toContain('ariaLabel?: string');
    expect(source).toContain('readonly?: boolean');
    expect(source).toContain('issues?: readonly SourceIssue[]');
    expect(source).toContain('oninput?: (value: string) => void');
  });

  it('reaches CodeMirror only through the lazy runtime', () => {
    expect(source).toContain("from './lazy'");
    expect(source).toContain('loadSourceEditor()');
    expect(source).not.toMatch(/from ['"]@codemirror\//);
  });

  it('reports every keystroke to the owner', () => {
    expect(source).toContain('onChange: next => props.current.oninput?.(next)');
  });

  it('warns about constructs the source view degrades', () => {
    expect(source).toContain('role="status"');
    expect(source).toContain('issues');
  });
});

describe('shell wiring for the first source entry (N73)', () => {
  // The shell cannot be mounted in this setup, so its side of the contract is
  // pinned structurally (the same technique `shell.test.ts` uses for the
  // source-mode wiring).
  const shell = readFileSync(resolve(here, '../../shell/AppShell.tsx'), 'utf8');

  it('hands the stored bytes to the source view while the opened document is intact', () => {
    expect(shell).toContain('let openedDoc: PMNode | null = null');
    expect(shell).toContain('openedMarkdown = \'\'');
    expect(shell).toContain('const sourceOriginalMarkdown =');
    expect(shell).toContain('currentDoc === openedDoc');
    expect(shell).toContain('originalMarkdown={huge ? undefined : sourceOriginalMarkdown}');
    // The open path records the text it parsed the document from.
    expect(shell).toContain('openedDoc = huge ? null : currentDoc');
    expect(shell).toContain('openedMarkdown = huge ? \'\' : markdown');
  });

  it('skips the source-draft write when the session is clean', () => {
    expect(shell).toContain('sourceModeRef?.sourceDirty?.() === false');
    const flushBody = shell
      .split('function flushSourceDraftBeforeExit')[1]
      .split('async function askCloseChoice')[0];
    expect(flushBody).toContain('dirty !== false');
    // An unedited document is saved as its stored bytes, not the canonical
    // serialization, so a pending save cannot normalise it either.
    expect(shell).toContain('if (currentDoc === openedDoc) return openedMarkdown');
    // The exit parse must not mark another save: the raw draft was already
    // written, and a second save would replace its spelling with the
    // canonical one.
    const docChangeBody = shell
      .split('function handleSourceDocChange')[1]
      .split('/**')[0];
    expect(docChangeBody).not.toContain('autosave?.change()');
  });
});

describe('CodeMirror runtime module', () => {
  const source = read('codemirror.ts');

  it('is built on the four selected packages', () => {
    for (const pkg of [
      '@codemirror/state',
      '@codemirror/view',
      '@codemirror/language',
      '@codemirror/lang-markdown',
    ]) {
      expect(source).toContain(`from '${pkg}'`);
    }
  });

  it('styles through design tokens, not literal colors', () => {
    expect(source).toContain('var(--color-');
    expect(source).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    expect(source).not.toMatch(/rgb\(|hsl\(/);
  });

  it('binds Ctrl+] / Ctrl+[ to list line indentation via the pure helper', () => {
    expect(source).toContain("from './lineIndent'");
    expect(source).toContain("key: 'Mod-]'");
    expect(source).toContain("key: 'Mod-['");
    expect(source).toContain('computeLineIndentEdits');
  });

  it('reuses the Tauri CSP nonce for its runtime-injected stylesheet', () => {
    // Without this the production CSP blocks style-mod's <style> tag and the
    // source view falls back to unstyled block layout (gutter above text).
    const nonceHelper = readFileSync(resolve(here, '../cspNonce.ts'), 'utf8');
    expect(source).toContain('EditorView.cspNonce.of(readCspNonce())');
    expect(source).toContain("from '../cspNonce'");
    expect(nonceHelper).toContain("querySelector<HTMLElement>('style[nonce], script[nonce]')");
  });
});
