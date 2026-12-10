/**
 * Source-mode exit contract (node N43 rework 3).
 *
 * The component renders its own rich/source toggle, so it must not leave
 * source mode on its own: the host owns autosave and has to capture the raw
 * draft *before* the exit parse replaces formatting-only edits (`*` vs `-`,
 * blank lines, table alignment) with the canonical rich serialization.
 *
 * These tests mount the real `SourceMode` over a fake CodeMirror runtime
 * (`./lazy` mocked) and click the component's own toolbar button, i.e. the
 * exact path that bypassed the flush before this rework:
 *
 * * a formatting-only edit typed in source mode is visible to the host gate and
 *   survives the exit as raw text;
 * * a refused gate (`false`, e.g. a failed save) keeps the session open;
 * * the gate is awaited before `onDocChange` / `onModeChange(false)`.
 */
// Vitest resolves bare `svelte` through its server entry (mount is unavailable
// there). This test needs the real client runtime, so it reaches the client
// entry by file path; the component itself is compiled in client mode by the
// Svelte Vite plugin.
// Vitest resolves bare `svelte` through its server entry, where lifecycle
// hooks and `mount` are unavailable. Point the component's own `svelte` import
// at the client runtime so it mounts for real in jsdom.
vi.mock('svelte', async () => {
  // @ts-expect-error -- file-path import of the package's client entry
  return await import('../../../../../node_modules/svelte/src/index-client.js');
});
// The compiler prepends this side-effect import; its server entry is a no-op,
// so point it at the client one that installs the DOM operations.
vi.mock('svelte/internal/init-operations', async () => {
  // @ts-expect-error -- file-path import of the package's client entry
  return await import('../../../../../node_modules/svelte/src/internal/init-operations.js');
});

// @ts-expect-error -- file-path import of the package's client entry
import { flushSync, mount, tick, unmount } from '../../../../../node_modules/svelte/src/index-client.js';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('./lazy', () => {
  function createSourceEditor(
    host: HTMLElement,
    options: {
      doc: string;
      onChange: (next: string) => void;
      readOnly?: boolean;
      ariaLabel?: string;
    },
  ) {
    const textarea = document.createElement('textarea');
    textarea.value = options.doc;
    textarea.setAttribute('aria-label', options.ariaLabel ?? 'source');
    textarea.readOnly = options.readOnly ?? false;
    textarea.addEventListener('input', () => options.onChange(textarea.value));
    host.appendChild(textarea);
    return {
      setReadOnly(readOnly: boolean) {
        textarea.readOnly = readOnly;
      },
      setDoc(next: string) {
        if (textarea.value !== next) textarea.value = next;
      },
      focus() {},
      destroy() {
        textarea.remove();
      },
    };
  }
  return { loadSourceEditor: () => Promise.resolve({ createSourceEditor }) };
});

import SourceMode from './SourceMode.svelte';
import { sourceMarkdownToEditorDoc } from './convert';

/** Mount SourceMode in source mode and wait for the (fake) editor runtime. */
async function mountSourceMode(options: {
  onBeforeExit?: () => boolean | Promise<boolean>;
  initialMarkdown?: string;
}) {
  const target = document.createElement('div');
  document.body.appendChild(target);
  const doc = sourceMarkdownToEditorDoc(options.initialMarkdown ?? '- item\n').doc;
  const calls: string[] = [];
  let view: any = null;
  const ctx = {
    target,
    calls,
    gateCalls: 0,
    get view() {
      return view;
    },
  };

  view = mount(SourceMode as any, {
    target,
    props: {
      doc,
      initialSource: true,
      onModeChange: (active: boolean) => calls.push(active ? 'source' : 'rich'),
      onDocChange: () => calls.push('doc'),
      onBeforeExit: async () => {
        ctx.gateCalls += 1;
        calls.push('gate');
        return options.onBeforeExit ? await options.onBeforeExit() : true;
      },
    },
  });

  await tick();
  // The editor runtime resolves through a dynamic import even when mocked, so
  // wait for the textarea it mounts instead of guessing a microtask count.
  await vi.waitFor(() => {
    if (!target.querySelector('textarea')) throw new Error('editor not mounted yet');
  });
  return ctx;
}

function typeInSource(ctx: { target: HTMLElement }, text: string): void {
  const textarea = ctx.target.querySelector('textarea') as HTMLTextAreaElement;
  textarea.value = text;
  flushSync(() => textarea.dispatchEvent(new Event('input', { bubbles: true })));
}

function clickToolbarToggle(ctx: { target: HTMLElement }): void {
  const button = ctx.target.querySelector('button.toggle') as HTMLButtonElement;
  expect(button, 'component toolbar toggle').not.toBeNull();
  flushSync(() => button.click());
}

let cleanup: (() => void) | null = null;

afterEach(() => {
  cleanup?.();
  cleanup = null;
});

describe('SourceMode component-owned exit', () => {
  it('routes a formatting-only edit through the host gate before exiting', async () => {
    let disk = '';
    let markdownAtGate: string | null = null;
    const ctx = await mountSourceMode({
      initialMarkdown: '- item\n',
      onBeforeExit: () => {
        // The host's gate reads `currentMarkdown()` while the session is still
        // open; a real host flushes that raw text (this is the "disk" here).
        markdownAtGate = ctx.view.currentMarkdown();
        disk = markdownAtGate ?? '';
        return true;
      },
    });
    cleanup = () => {
      unmount(ctx.view);
      ctx.target.remove();
    };

    // `*` instead of the serializer's `-`, plus a trailing blank line: the
    // parsed document is unchanged, so only the raw text carries the edit.
    typeInSource(ctx, '* item\n\n');
    clickToolbarToggle(ctx);

    await vi.waitFor(() => expect(ctx.calls).toContain('rich'));

    expect(ctx.gateCalls).toBe(1);
    expect(markdownAtGate).toBe('* item\n\n');
    expect(disk).toBe('* item\n\n');
    expect(disk).toContain('* item');
    expect(disk.endsWith('\n\n')).toBe(true);
    // Ordering: the host saves before the session reports the parsed document.
    expect(ctx.calls).toEqual(['source', 'gate', 'doc', 'rich']);
    expect(ctx.view.currentMarkdown()).toBeNull();
  });

  it('keeps the session open when the host refuses the exit', async () => {
    const ctx = await mountSourceMode({
      onBeforeExit: () => false,
    });
    cleanup = () => {
      unmount(ctx.view);
      ctx.target.remove();
    };

    typeInSource(ctx, '* item\n\n');
    clickToolbarToggle(ctx);

    await tick();
    await Promise.resolve();

    expect(ctx.gateCalls).toBe(1);
    expect(ctx.calls).not.toContain('doc');
    expect(ctx.calls).not.toContain('rich');
    expect(ctx.view.currentMarkdown()).toBe('* item\n\n');
    expect(ctx.target.querySelector('textarea')?.value).toBe('* item\n\n');
  });
});
