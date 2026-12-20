/**
 * Dialog contract (N62).
 *
 * Structural checks over `Dialog.tsx`: accessibility wiring, IME guard,
 * backdrop dismissal and the prompt call sites. The behaviour that needs a
 * live DOM (mounting, real key events, focus) is covered in
 * `Dialog.dom.test.ts`; the framework-free rules live in `promptDialog.test.ts`.
 */
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

const here = dirname(fileURLToPath(import.meta.url));
const style = readFileSync(resolve(here,'Dialog.css'),'utf8');
const treeStyle = readFileSync(resolve(here,'DialogTree.css'),'utf8');
const treeSource = readFileSync(resolve(here,'DialogTree.tsx'),'utf8');
const source = readFileSync(resolve(here,'Dialog.tsx'),'utf8') + style;

describe('Dialog accessibility contract', () => {
  it('is a labelled modal dialog', () => {
    expect(source).toContain('role="dialog"');
    expect(source).toContain('aria-modal="true"');
    expect(source).toContain('aria-labelledby={titleId}');
    expect(source).toContain('aria-describedby={config.hint ? hintId : undefined}');
  });

  it('keeps the backdrop out of the accessibility tree and the click path', () => {
    expect(source).toContain('className="dialog-scrim" aria-hidden="true"');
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
    expect(source).toContain('const submittable = isPromptValuesSubmittable(config, values)');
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
    expect(source).toContain('onCompositionStart={() => { composing.current = true; }}');
    expect(source).toContain('onCompositionEnd={');
    expect(source).toContain('COMPOSITION_GRACE_MS');
    expect(source).toContain('ignoreEnterUntil.current = Date.now() + COMPOSITION_GRACE_MS');
  });

  it('re-checks the composition state inside submit()', () => {
    const submitBody = source.slice(source.indexOf('function submit()'), source.indexOf('function focusables()'));
    expect(submitBody).toContain('compositionGraceActive()');
  });

  it('leaves Enter on the select trigger button to the dropdown / implicit submission', () => {
    expect(source).toContain('event.target instanceof HTMLButtonElement');
  });

  it('cancels only when both press and release happen on the layer', () => {
    expect(source).toContain('onPointerDown={handleLayerPointerDown}');
    expect(source).toContain('onPointerUp={handleLayerPointerUp}');
    expect(source).toContain('pressStartedOnLayer.current = event.target === event.currentTarget');
    expect(source).toContain('const releasedOnLayer = event.target === event.currentTarget');
    expect(source).toContain('if (pressedOnLayer && releasedOnLayer)');
  });

  it('renders the confirm label verbatim as the action', () => {
    expect(source).toContain('{config.confirmLabel}');
    expect(source).toContain('{config.cancelLabel}');
  });
});

describe('Dialog field rendering', () => {
  it('renders the custom Select when options are provided, an input otherwise', () => {
    expect(source).toContain("config.control === 'select'");
    expect(source).toContain('<Select');
    expect(source).toContain("import Select from './Select'");
    expect(source).toContain('triggerClassName="dialog-field"');
    expect(source).toContain('id={fieldId}');
    expect(source).toContain('config.options?.map(option => ({ value: option.value, label: option.label }))');
    expect(source).toContain('<input');
    expect(source).toContain('value={values[0]}');
    expect(source).not.toContain('<select');
  });

  it('renders extra fields under the primary control', () => {
    expect(source).toContain('{config.fields.map((extra, index) =>');
    expect(source).toContain('value={values[index + 1]}');
  });

  it('renders a colour palette instead of a free-form colour input', () => {
    expect(source).toContain("config.control === 'swatch'");
    expect(source).toContain('className="dialog-swatches"');
    expect(source).toContain('aria-pressed={values[0] === swatch}');
  });

  it('renders the folder-tree picker for tree prompts and confirms on Enter over a row', () => {
    expect(source).toContain("config.control === 'tree'");
    expect(source).toContain('<DialogTree');
    expect(source).toContain("import DialogTree from './DialogTree'");
    expect(source).toContain("import './DialogTree.css'");
    expect(source).toContain("closest<HTMLElement>('.dialog-tree-option')");
    expect(source).toContain('onconfirm(next, values.slice(1))');
  });
});

describe('DialogTree contract', () => {
  it('exposes a listbox of option buttons with chevron toggles for parents', () => {
    expect(treeSource).toContain('role="listbox"');
    expect(treeSource).toContain('role="option"');
    expect(treeSource).toContain('aria-selected={selected}');
    expect(treeSource).toContain('aria-expanded={!isCollapsed}');
    expect(treeSource).toContain('dialog-tree-toggle');
    expect(treeSource).toContain('dialog-tree-toggle-spacer');
    expect(treeSource).toContain('<Glyph name={isRoot ? \'tree\' : \'folder\'} size={15} />');
    // Chevrons are never tab stops; options are.
    expect(treeSource).toContain('tabIndex={-1}');
    expect(treeSource).toContain('onClick={() => onPick(rowValue)}');
    expect(treeSource).toContain('INDENT_STEP');
  });

  it('styles the tree with tokens, a scrollable panel, states and reduced motion', () => {
    expect(treeStyle).not.toMatch(/#[0-9a-f]{3,8}\b/i);
    expect(treeStyle).not.toMatch(/\brgba?\(/i);
    expect(treeStyle).toContain('overflow-y: auto');
    expect(treeStyle).toContain('max-height: min(280px, 40dvh)');
    expect(treeStyle).toContain('var(--color-accent-soft)');
    expect(treeStyle).toContain('var(--color-surface-muted)');
    expect(treeStyle).toContain('var(--color-focus-ring)');
    expect(treeStyle).toContain('var(--duration-fast)');
    expect(treeStyle).toContain('@media (prefers-reduced-motion: reduce)');
    expect(treeStyle).toContain('transition: none');
  });
});

describe('Dialog styling', () => {
  it('uses design tokens instead of invented colours', () => {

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
    resolve(here, '../features/explorer/ExplorerTree.tsx'),
    resolve(here, '../features/notelist/NoteList.tsx'),
    resolve(here, '../features/editor/Editor.tsx'),
    resolve(here, '../features/tags/TagsPanel.tsx'),
  ];

  it('no longer uses the native window.prompt', () => {
    for (const file of files) {
      const text = readFileSync(file, 'utf8');
      expect(text).not.toContain('window.prompt');
    }
  });

  it('renders the cursor-anchored confirm popover from the shared prompt hook', () => {
    const prompt = readFileSync(resolve(here, 'usePrompt.tsx'), 'utf8');
    expect(prompt).toContain('<ConfirmPopover');
    expect(prompt).toContain('function askConfirmAt(');
    expect(prompt).toContain('resolve(confirmed)');
    const css = readFileSync(resolve(here, 'ConfirmPopover.css'), 'utf8');
    expect(css).not.toMatch(/#[0-9a-f]{3,8}\b/i);
    expect(css).not.toMatch(/\brgba?\(/i);
    expect(css).toContain('var(--color-danger-soft)');
    expect(css).toContain('var(--color-danger)');
    expect(css).toContain('var(--shadow-lg)');
    expect(css).toContain('border-radius: 13px');
    expect(css).toContain('zn-reveal 130ms var(--ease-arrive)');
  });

  it('renders the in-app dialog and awaits its value', () => {
    for (const file of files) {
      const text = readFileSync(file, 'utf8');
      if (!file.endsWith('Editor.tsx')) {
        expect(text).toContain('usePrompt()');
        expect(text).toContain('{dialog}');
        expect(readFileSync(resolve(here, 'usePrompt.tsx'), 'utf8')).toContain('<Dialog');
        continue;
      }
      expect(text).toContain("from '../../components/Dialog'");
      expect(text).toContain('<Dialog');
      expect(text).toContain('oncancel={() => settlePrompt(null)}');
    }
    // The hosts either use the shared request builder or the form variant.
    for (const file of files) {
      const text = readFileSync(file, 'utf8');
      expect(text).toMatch(/createPromptRequest|resolvePromptConfig|usePrompt\(\)/);
    }
  });

  it('passes an imperative confirm label at every call site', () => {
    const [explorer, notelist, editor, tags] = files.map((file) =>
      readFileSync(file, 'utf8'),
    );
    // Explorer: move / batch tag, plus the `askConfirm` helper's
    // `confirmLabel` parameter (N22 added batch prompts). Renames and new
    // folders are now in place, so neither opens a prompt dialog.
    expect(explorer.match(/confirmLabel:/g)?.length).toBe(2);
    expect(explorer).not.toContain('重命名${kind}');
    // NoteList: move / tag; rename is inline now and delete uses the anchored popover.
    expect(notelist.match(/confirmLabel:/g)?.length).toBe(2);
    expect(notelist).not.toContain("title: '重命名笔记'");
    expect(notelist).not.toContain('移入回收站？');
    expect(notelist).toContain('askConfirmAt(');
    expect(notelist).toContain('buildDeleteConfirm');
    // Editor: link insert prompt, the comment publish prompt (N87), plus the
    // edit-link prompt added with the block/link editing batch.
    expect(editor.match(/confirmLabel:/g)?.length).toBe(3);
    expect(tags.match(/confirmLabel:/g)?.length).toBe(3);
  });
});
