/**
 * Dialog contract (N62).
 *
 * Structural checks over `Dialog.svelte`: accessibility wiring, IME guard,
 * backdrop dismissal and the prompt call sites. The behaviour that needs a
 * live DOM (mounting, real key events, focus) is covered in
 * `Dialog.dom.test.ts`; the framework-free rules live in `promptDialog.test.ts`.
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

  it('traps Tab inside the panel, including when the panel itself has focus', () => {
    expect(source).toContain("event.key === 'Tab'");
    expect(source).toContain('trapFocus(event)');
    expect(source).toContain('active === first || active === panel');
    expect(source).toContain('active === last || active === panel');
    expect(source).toContain('first.focus()');
    expect(source).toContain('last.focus()');
  });
});

describe('Dialog focus contract', () => {
  it('focuses the first control and selects the prefill on open', () => {
    expect(source).toContain('const first = controls[0]');
    expect(source).toContain('first?.focus()');
    expect(source).toContain('first instanceof HTMLInputElement');
    expect(source).toContain('first.select()');
  });

  it('returns focus to the element that opened it', () => {
    expect(source).toContain('document.activeElement');
    expect(source).toContain('previous?.isConnected');
    expect(source).toContain('previous.focus()');
  });

  it('registers the Escape listener only for the dialog lifetime', () => {
    expect(source).toContain("document.addEventListener('keydown', onDocumentKeydown)");
    expect(source).toContain("document.removeEventListener('keydown', onDocumentKeydown)");
  });
});

describe('Dialog value and keyboard contract', () => {
  it('disables confirm until the value is submittable', () => {
    expect(source).toContain('const submittable = $derived(isPromptValuesSubmittable(config, values))');
    expect(source).toContain('disabled={!submittable}');
    expect(source).toContain('!submittable');
  });

  it('routes Enter to confirm and Escape to cancel', () => {
    expect(source).toContain('promptKeyAction(event.key)');
    expect(source).toContain("if (action === 'cancel')");
    expect(source).toContain('oncancel()');
    expect(source).toContain('submit()');
  });

  it('does not confirm while an IME composition is active', () => {
    expect(source).toContain('event.isComposing');
    expect(source).toContain('event.keyCode === 229');
    expect(source).toContain('compositionGraceActive()');
  });

  it('tracks composition start/end and keeps a grace window for WebKit', () => {
    expect(source).toContain('oncompositionstart={handleCompositionStart}');
    expect(source).toContain('oncompositionend={handleCompositionEnd}');
    expect(source).toContain('COMPOSITION_GRACE_MS');
    expect(source).toContain('ignoreEnterUntil = Date.now() + COMPOSITION_GRACE_MS');
  });

  it('re-checks the composition state inside submit()', () => {
    const submitBody = source.slice(source.indexOf('function submit()'), source.indexOf('function focusables()'));
    expect(submitBody).toContain('compositionGraceActive()');
  });

  it('leaves Enter on a select to the native popup / implicit submission', () => {
    expect(source).toContain('event.target instanceof HTMLSelectElement');
  });

  it('cancels only when both press and release happen on the layer', () => {
    expect(source).toContain('onpointerdown={handleLayerPointerDown}');
    expect(source).toContain('onpointerup={handleLayerPointerUp}');
    expect(source).toContain('pressStartedOnLayer = event.target === event.currentTarget');
    expect(source).toContain('const releasedOnLayer = event.target === event.currentTarget');
    expect(source).toContain('if (pressedOnLayer && releasedOnLayer)');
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

  it('renders extra fields under the primary control', () => {
    expect(source).toContain('{#each config.fields as extra, index (index)}');
    expect(source).toContain('bind:value={values[index + 1]}');
  });

  it('renders a colour palette instead of a free-form colour input', () => {
    expect(source).toContain("config.control === 'swatch'");
    expect(source).toContain('class="dialog-swatches"');
    expect(source).toContain('aria-pressed={values[0] === swatch}');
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
    resolve(here, '../features/editor/Editor.svelte'),
    resolve(here, '../features/tags/TagsPanel.svelte'),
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
      expect(text).toContain('<Dialog');
      expect(text).toContain('oncancel={() => settlePrompt(null)}');
    }
    // The hosts either use the shared request builder or the form variant.
    for (const file of files) {
      const text = readFileSync(file, 'utf8');
      expect(text).toMatch(/createPromptRequest|resolvePromptConfig/);
    }
  });

  it('passes an imperative confirm label at every call site', () => {
    const [explorer, notelist, editor, tags] = files.map((file) =>
      readFileSync(file, 'utf8'),
    );
    // Explorer: new folder / new note / rename / move / batch tag, plus the
    // `askConfirm` helper's `confirmLabel` parameter (N22 added batch prompts).
    expect(explorer.match(/confirmLabel:/g)?.length).toBe(6);
    // Note list: create / rename / move / batch tag, plus the helper parameter.
    expect(notelist.match(/confirmLabel:/g)?.length).toBe(5);
    // Editor: link insert prompt, plus the comment publish prompt added by N87.
    expect(editor.match(/confirmLabel:/g)?.length).toBe(2);
    expect(tags.match(/confirmLabel:/g)?.length).toBe(3);
  });
});
