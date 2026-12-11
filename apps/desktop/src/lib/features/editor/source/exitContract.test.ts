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
import { markdownToEditorDoc } from '../md/toEditor';

/** Mount SourceMode in source mode and wait for the (fake) editor runtime. */
async function mountSourceMode(options: {
  onBeforeExit?: () => boolean | Promise<boolean>;
  initialMarkdown?: string;
  /** Raw Markdown for a session that starts without a document (N59). */
  sourceMarkdown?: string;
  /**
   * The body the production open path parsed into the rich document (N73).
   *
   * When present the fake document comes from `md/toEditor` (not from the
   * source bridge) and `originalMarkdown` is passed the same bytes, exactly as
   * the shell does for a freshly opened note.
   */
  openedMarkdown?: string;
  /**
   * A document parsed by the production path *without* host-supplied bytes
   * (N88), e.g. after a rich-text edit or a programmatic construction. The
   * source bridge has no original spelling for it.
   */
  docMarkdown?: string;
  /** Present when the host opened a >5 MB note directly in source mode. */
  largeDoc?: { noteId: number; size: { bytes: number; lines: number } };
  confirmRichSwitch?: () => boolean | Promise<boolean>;
  /** What `onDocChange` receives (used to assert a %5 MB parse was skipped). */
  onDocChange?: (doc: any) => void;
}) {
  const target = document.createElement('div');
  document.body.appendChild(target);
  const parsedText = options.openedMarkdown ?? options.docMarkdown;
  const doc =
    parsedText !== undefined
      ? markdownToEditorDoc(parsedText).doc
      : sourceMarkdownToEditorDoc(options.initialMarkdown ?? '- item\n').doc;
  const calls: string[] = [];
  let view: any = null;
  const ctx = {
    target,
    calls,
    gateCalls: 0,
    confirmCalls: 0,
    get view() {
      return view;
    },
  };

  view = mount(SourceMode as any, {
    target,
    props: {
      doc,
      initialSource: true,
      initialMarkdown: options.sourceMarkdown,
      originalMarkdown: options.openedMarkdown,
      largeDoc: options.largeDoc ?? null,
      confirmRichSwitch: async () => {
        ctx.confirmCalls += 1;
        return options.confirmRichSwitch ? await options.confirmRichSwitch() : true;
      },
      onModeChange: (active: boolean) => calls.push(active ? 'source' : 'rich'),
      onDocChange: (next: any) => {
        calls.push('doc');
        options.onDocChange?.(next);
      },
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

function clickWarningAction(ctx: { target: HTMLElement }, action: string): void {
  const button = ctx.target.querySelector(
    `[data-action="${action}"]`,
  ) as HTMLButtonElement | null;
  expect(button, `warning action ${action}`).not.toBeNull();
  flushSync(() => button!.click());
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

describe('first entry with the stored bytes (N73)', () => {
  it('shows the original text and reports an untouched session as clean', async () => {
    const original = '* item\n\n';
    let markdownAtGate: string | null = null;
    const ctx = await mountSourceMode({
      openedMarkdown: original,
      onBeforeExit: () => {
        markdownAtGate = ctx.view.currentMarkdown();
        return true;
      },
    });
    cleanup = () => {
      unmount(ctx.view);
      ctx.target.remove();
    };

    expect(ctx.view.currentMarkdown()).toBe(original);
    expect(ctx.view.sourceDirty()).toBe(false);
    // Nothing was typed, so the host's save gate can skip the write.
    clickToolbarToggle(ctx);

    await vi.waitFor(() => expect(ctx.calls).toContain('rich'));
    expect(markdownAtGate).toBe(original);
    // The session still hands its (unchanged) document back, but it is the
    // same object the host opened, so the host marks no change.
    expect(ctx.calls).toEqual(['source', 'gate', 'doc', 'rich']);
    expect(ctx.view.currentMarkdown()).toBeNull();
  });

  it('marks a real edit as dirty', async () => {
    const ctx = await mountSourceMode({ openedMarkdown: '* item\n' });
    cleanup = () => {
      unmount(ctx.view);
      ctx.target.remove();
    };

    typeInSource(ctx, '- item\n');
    expect(ctx.view.sourceDirty()).toBe(true);
    expect(ctx.view.currentMarkdown()).toBe('- item\n');
  });
});

describe('documents without original bytes (N88)', () => {
  // `\*not em*` parses to the literal text `*not em*`; the canonical source
  // spelling is `*not em*`, which re-parses as live emphasis. A rich-text edit
  // produces exactly this kind of document with no registered original.
  const stored = `${String.fromCharCode(92)}*not em*\n`;
  const canonical = '*not em*\n';

  it('warns on the first entry and writes nothing when the user keeps the original', async () => {
    let writes = 0;
    const ctx = await mountSourceMode({
      docMarkdown: stored,
      onBeforeExit: () => {
        if (ctx.view.sourceDirty() !== false) writes += 1;
        return true;
      },
    });
    cleanup = () => {
      unmount(ctx.view);
      ctx.target.remove();
    };

    // The prompt is visible immediately, before any exit, and states both
    // risks: the shown spelling may be normalised and an exit may rewrite.
    const warning = ctx.target.querySelector('.original-warning');
    expect(warning, 'missing-original warning').not.toBeNull();
    expect(warning!.textContent).toContain('原始内容');
    expect(warning!.textContent).toContain('可能已被整理过');
    expect(warning!.textContent).toContain('可能随之改变');
    expect(ctx.view.currentMarkdown()).toBe(canonical);
    expect(ctx.view.sourceDirty()).toBe(false);

    clickWarningAction(ctx, 'keep-original');
    await vi.waitFor(() => expect(ctx.calls).toContain('rich'));

    expect(ctx.gateCalls).toBe(0);
    expect(writes).toBe(0);
    expect(ctx.calls).not.toContain('doc');
    expect(ctx.view.currentMarkdown()).toBeNull();
    expect(ctx.target.querySelector('.original-warning')).toBeNull();
  });

  it('writes the displayed text exactly once when the user chooses to save it', async () => {
    let writes = 0;
    let disk = '';
    let changed: any = null;
    const ctx = await mountSourceMode({
      docMarkdown: stored,
      onDocChange: (doc) => {
        changed = doc;
      },
      onBeforeExit: () => {
        disk = ctx.view.currentMarkdown() ?? '';
        writes += 1;
        return true;
      },
    });
    cleanup = () => {
      unmount(ctx.view);
      ctx.target.remove();
    };

    // Looking at the source is still free: only the explicit choice writes.
    expect(writes).toBe(0);
    clickWarningAction(ctx, 'save-displayed');
    await vi.waitFor(() => expect(ctx.calls).toContain('rich'));

    expect(writes).toBe(1);
    expect(disk).toBe(canonical);
    expect(ctx.calls).toEqual(['source', 'gate', 'doc', 'rich']);
    expect(ctx.view.currentMarkdown()).toBeNull();
    expect(changed).not.toBeNull();
    // The saved canonical text parses as emphasis; the warning existed because
    // that rewrite is exactly what the user was asked about.
    let hasEm = false;
    changed.descendants((node: any) => {
      if (node.marks.some((mark: any) => mark.type.name === 'em')) hasEm = true;
      return true;
    });
    expect(hasEm).toBe(true);
  });
});

describe('huge-note exit (N59)', () => {
  const huge = { noteId: 42, size: { bytes: 6 * 1024 * 1024, lines: 40_000 } };
  const source = '# Huge\n\nbody\n';

  it('never parses when the rich-switch confirmation is declined', async () => {
    const ctx = await mountSourceMode({
      sourceMarkdown: source,
      largeDoc: huge,
      confirmRichSwitch: () => false,
    });
    cleanup = () => {
      unmount(ctx.view);
      ctx.target.remove();
    };

    clickToolbarToggle(ctx);
    await tick();
    await Promise.resolve();

    expect(ctx.confirmCalls).toBe(1);
    // The confirmation runs before the save gate, so a declined switch never
    // flushes or exits.
    expect(ctx.calls).not.toContain('gate');
    expect(ctx.calls).not.toContain('doc');
    expect(ctx.calls).not.toContain('rich');
    expect(ctx.view.currentMarkdown()).toBe(source);
  });

  it('parses and reports the document only after the user confirms', async () => {
    let changed: any = null;
    const ctx = await mountSourceMode({
      sourceMarkdown: source,
      largeDoc: huge,
      confirmRichSwitch: () => true,
      onDocChange: (doc) => {
        changed = doc;
      },
    });
    cleanup = () => {
      unmount(ctx.view);
      ctx.target.remove();
    };

    typeInSource(ctx, '# Huge\n\n**edited**\n');
    clickToolbarToggle(ctx);

    await vi.waitFor(() => expect(ctx.calls).toContain('rich'));

    expect(ctx.confirmCalls).toBe(1);
    expect(ctx.gateCalls).toBe(1);
    expect(ctx.calls).toEqual(['source', 'gate', 'doc', 'rich']);
    expect(changed).not.toBeNull();
    expect(changed.textContent).toBe('Hugeedited');
    expect(ctx.view.currentMarkdown()).toBeNull();
  });

  it('does not parse a huge note on an implicit exit', async () => {
    let changed = false;
    const ctx = await mountSourceMode({
      sourceMarkdown: source,
      largeDoc: huge,
      onDocChange: () => {
        changed = true;
      },
    });
    cleanup = () => {
      unmount(ctx.view);
      ctx.target.remove();
    };

    typeInSource(ctx, '# Huge\n\nunsaved draft\n');
    // The host's close/switch/unmount path, which already flushed the raw
    // draft, must not parse the 5 MB body.
    ctx.view.exitSourceNow();
    await tick();

    expect(changed).toBe(false);
    expect(ctx.calls).not.toContain('doc');
    expect(ctx.calls).toContain('rich');
    expect(ctx.view.currentMarkdown()).toBeNull();
  });
});
