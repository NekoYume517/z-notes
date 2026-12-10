/**
 * Ctrl+K link integration (N66).
 *
 * The toolbar label promised Ctrl+K but the keymap only toggled an existing
 * link: outside a link the command returned `false` and nothing happened. This
 * file mounts the real `Editor.svelte`, dispatches a keydown on the
 * ProseMirror surface, and drives the in-app dialog, so the whole wiring
 * (keymap → host callback → prompt → document transaction) is exercised:
 *
 * * Ctrl+K outside a link opens the insert-link dialog;
 * * leaving the display text empty falls back to the address as the text;
 * * Ctrl+K inside a link still removes it without opening a dialog.
 */
// Vitest resolves bare `svelte` through its server entry, where lifecycle
// hooks and `mount` are unavailable. Point the component's own `svelte` import
// at the client runtime so it mounts for real in jsdom.
vi.mock('svelte', async () => {
  // @ts-expect-error -- file-path import of the package's client entry
  return await import('../../../../node_modules/svelte/src/index-client.js');
});
// The compiler prepends this side-effect import; its server entry is a no-op,
// so point it at the client one that installs the DOM operations.
vi.mock('svelte/internal/init-operations', async () => {
  // @ts-expect-error -- file-path import of the package's client entry
  return await import('../../../../node_modules/svelte/src/internal/init-operations.js');
});

// jsdom implements client rects for elements but not for Ranges, and
// ProseMirror queries Range rects while syncing the DOM selection. Zero rects
// are enough for a headless run; without this the keydown handler throws.
const rangeProto = Range.prototype as Range & {
  getClientRects?: () => DOMRectList;
  getBoundingClientRect?: () => DOMRect;
};
if (typeof rangeProto.getClientRects !== 'function') {
  rangeProto.getClientRects = () => [] as unknown as DOMRectList;
}
if (typeof rangeProto.getBoundingClientRect !== 'function') {
  rangeProto.getBoundingClientRect = () => new DOMRect(0, 0, 0, 0);
}

// @ts-expect-error -- file-path import of the package's client entry
import { flushSync, mount, tick, unmount } from '../../../../node_modules/svelte/src/index-client.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Node as PMNode } from 'prosemirror-model';

import Editor from './Editor.svelte';
import { editorSchema } from './schema';

interface Harness {
  target: HTMLElement;
  instance: { scrollToPosition?: (pos: number) => void };
  destroy: () => void;
}

const mounted: Harness[] = [];

afterEach(() => {
  while (mounted.length > 0) {
    mounted.pop()?.destroy();
  }
});

/** One paragraph holding the given inline children. */
function paragraph(...children: PMNode[]): PMNode {
  return editorSchema.node('doc', null, [editorSchema.node('paragraph', null, children)]);
}

function mountEditor(initialDoc: PMNode): Harness {
  const target = document.createElement('div');
  document.body.appendChild(target);
  const instance = mount(Editor as never, {
    target,
    props: { initialDoc } as never,
  });
  flushSync();
  const harness: Harness = {
    target,
    instance: instance as never,
    destroy: () => {
      unmount(instance);
      target.remove();
    },
  };
  mounted.push(harness);
  return harness;
}

/** Send Ctrl+K to the ProseMirror surface the way a real keyboard would. */
function pressCtrlK(target: HTMLElement): void {
  const surface = target.querySelector<HTMLElement>('.ProseMirror');
  if (!surface) throw new Error('editor surface not mounted');
  surface.focus();
  const event = new KeyboardEvent('keydown', {
    key: 'k',
    ctrlKey: true,
    bubbles: true,
    cancelable: true,
  });
  flushSync(() => surface.dispatchEvent(event));
}

function setInput(input: HTMLInputElement, value: string): void {
  flushSync(() => {
    input.value = value;
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

function submit(target: HTMLElement): void {
  const button = target.querySelector<HTMLButtonElement>('button[type="submit"]');
  if (!button) throw new Error('dialog submit button not rendered');
  flushSync(() => button.click());
}

describe('Editor Ctrl+K', () => {
  it('opens the insert-link dialog and uses the address when the text is empty', async () => {
    const h = mountEditor(paragraph(editorSchema.text('hello')));

    pressCtrlK(h.target);

    expect(h.target.querySelector('[role="dialog"]')).not.toBeNull();
    const fields = Array.from(
      h.target.querySelectorAll<HTMLInputElement>('input.dialog-field'),
    );
    expect(fields).toHaveLength(2);

    setInput(fields[0], 'https://example.com');
    // Display text deliberately left empty.
    submit(h.target);

    await tick();
    const anchor = h.target.querySelector<HTMLAnchorElement>('.ProseMirror a');
    expect(anchor).not.toBeNull();
    expect(anchor?.textContent).toBe('https://example.com');
    expect(anchor?.getAttribute('href')).toBe('https://example.com');
    expect(h.target.querySelector('[role="dialog"]')).toBeNull();
  });

  it('still unlinks when the cursor is inside a link, without opening a dialog', async () => {
    const linked = editorSchema.text('linked', [
      editorSchema.marks.link.create({ href: 'https://old.example' }),
    ]);
    const h = mountEditor(paragraph(linked));

    // Position 2 is inside the link text (inclusive marks stop at the edges).
    h.instance.scrollToPosition!(2);
    pressCtrlK(h.target);

    await tick();
    expect(h.target.querySelector('[role="dialog"]')).toBeNull();
    expect(h.target.querySelector('.ProseMirror a')).toBeNull();
    expect(h.target.querySelector('.ProseMirror')?.textContent).toContain('linked');
  });
});
