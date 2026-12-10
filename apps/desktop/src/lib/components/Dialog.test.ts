/**
 * Dialog contract (N62).
 *
 * As elsewhere in this project, the Vitest setup resolves `svelte` to its
 * server build, so components cannot be mounted and driven through the DOM
 * (see `features/notelist/NoteList.test.ts` for the same note). The component
 * is therefore pinned structurally, while every rule that can be decided
 * without a DOM — defaults, validation, keyboard mapping, move targets — is
 * covered behaviourally in `promptDialog.test.ts`.
 */
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

const here = dirname(fileURLToPath(import.meta.url));
const source = readFileSync(resolve(here, 'Dialog.svelte'), 'utf8');

describe('Dialog accessibility contract', () => {
  it('is a labelled modal dialog', () => {
    expect(source).toContain('role="dialog"');
    expect(source).toContain('aria-modal="true"');
    expect(source).toContain('aria-labelledby={titleId}');
    expect(source).toContain('aria-describedby={config.hint ? hintId : undefined}');
  });

  it('keeps the backdrop out of the accessibility tree and the click path', () => {
    expect(source).toContain('class="dialog-scrim" aria-hidden="true"');
    expect(source).toContain('pointer-events: none');
  });

  it('traps Tab inside the panel', () => {
    expect(source).toContain("event.key === 'Tab'");
    expect(source).toContain('trapFocus(event)');
    expect(source).toContain('first.focus()');
    expect(source).toContain('last.focus()');
  });
});

describe('Dialog focus contract', () => {
  it('focuses the field and selects the prefill on open', () => {
    expect(source).toContain('field?.focus()');
    expect(source).toContain('field.select()');
  });

  it('returns focus to the element that opened it', () => {
    expect(source).toContain('document.activeElement');
    expect(source).toContain('previous?.isConnected');
    expect(source).toContain('previous.focus()');
  });
});

describe('Dialog value and keyboard contract', () => {
  it('disables confirm until the value is submittable', () => {
    expect(source).toContain('const submittable = $derived(isPromptSubmittable(config, value))');
    expect(source).toContain('disabled={!submittable}');
    expect(source).toContain('if (!submittable)');
  });

  it('routes Enter to confirm and Escape to cancel', () => {
    expect(source).toContain('promptKeyAction(event.key)');
    expect(source).toContain("if (action === 'cancel')");
    expect(source).toContain('oncancel()');
    expect(source).toContain('submit()');
  });

  it('does not confirm while an IME composition is active', () => {
    expect(source).toContain('event.isComposing');
  });

  it('leaves Enter on a select to the native popup / implicit submission', () => {
    expect(source).toContain('event.target instanceof HTMLSelectElement');
  });

  it('cancels only for clicks on the layer itself', () => {
    expect(source).toContain('event.target === event.currentTarget');
    expect(source).toContain('onclick={handleBackdrop}');
  });

  it('renders the confirm label verbatim as the action', () => {
    expect(source).toContain('{config.confirmLabel}');
    expect(source).toContain('{config.cancelLabel}');
  });
});

describe('Dialog field rendering', () => {
  it('renders a select when options are provided, an input otherwise', () => {
    expect(source).toContain("config.control === 'select'");
    expect(source).toContain('<select');
    expect(source).toContain('<input');
    expect(source).toContain('bind:value');
  });
});

describe('Dialog styling', () => {
  it('uses design tokens instead of invented colours', () => {
    const style = source.slice(source.indexOf('<style>'));
    expect(style).not.toMatch(/#[0-9a-f]{3,8}\b/i);
    expect(style).not.toMatch(/\brgba?\(/i);
    expect(style).toContain('var(--color-surface)');
    expect(style).toContain('var(--color-accent)');
    expect(style).toContain('var(--color-focus-ring)');
    expect(style).toContain('var(--z-modal');
  });
});

describe('prompt call sites', () => {
  const files = [
    resolve(here, '../features/explorer/ExplorerTree.svelte'),
    resolve(here, '../features/notelist/NoteList.svelte'),
  ];

  it('no longer uses the native window.prompt', () => {
    for (const file of files) {
      const text = readFileSync(file, 'utf8');
      expect(text).not.toContain('window.prompt');
    }
  });

  it('renders the in-app dialog and awaits its value', () => {
    for (const file of files) {
      const text = readFileSync(file, 'utf8');
      expect(text).toContain("from '../../components/Dialog.svelte'");
      expect(text).toContain('createPromptRequest');
      expect(text).toContain('<Dialog');
      expect(text).toContain('oncancel={() => settlePrompt(null)}');
    }
  });

  it('passes an imperative confirm label at every call site', () => {
    const explorer = readFileSync(files[0], 'utf8');
    const notelist = readFileSync(files[1], 'utf8');
    expect(explorer.match(/confirmLabel:/g)?.length).toBe(4);
    expect(notelist.match(/confirmLabel:/g)?.length).toBe(2);
  });
});
