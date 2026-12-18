/**
 * Inline `#tag` autocomplete (N79).
 *
 * Pure helpers are tested against real `EditorState`s; the plugin is exercised
 * through a real `EditorView` (jsdom) so debouncing, the catalogue cache and
 * key handling all run for real. The last block mounts the actual `Editor.svelte`
 * and walks the wiring: type `#` → candidates appear → Enter inserts `#tag `.
 */
import { flushSync, mount, tick, unmount } from './testEditor';

// jsdom implements client rects for elements but not for Ranges, and
// ProseMirror queries Range rects while syncing the DOM selection.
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

import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Node as PMNode } from 'prosemirror-model';
import { EditorState, TextSelection, type Plugin } from 'prosemirror-state';
import { EditorView } from 'prosemirror-view';

import type { TagEntryDto } from '../../ipc/bindings';
import Editor from './Editor';
import {
  createTagPlugin,
  filterTagCompletions,
  tagCompletionTargetAt,
  tagCompletionTransaction,
  type TagCompletionController,
} from './tagPlugin';
// tagPlugin reuses linkPlugin's shared debounce constant (not re-exported).
import { DEFAULT_DEBOUNCE_MS } from './linkPlugin';
import { editorSchema } from './schema';

/* -------------------------------------------------------------------------- */
/* Helpers                                                                     */
/* -------------------------------------------------------------------------- */

const ENTRIES: TagEntryDto[] = [
  { path: 'work', name: 'work', depth: 0, color: null, count: 3 },
  { path: 'work/projects', name: 'projects', depth: 1, color: '#3b82f6', count: 1 },
  { path: 'life', name: 'life', depth: 0, color: null, count: 0 },
];

function paragraph(...children: PMNode[]): PMNode {
  return editorSchema.node('doc', null, [editorSchema.node('paragraph', null, children)]);
}

/** A one-paragraph document with the caret at `caret` (text offsets). */
function stateAt(text: string, caret = text.length, plugins: Plugin[] = []): EditorState {
  const children = text.length > 0 ? [editorSchema.text(text)] : [];
  const state = EditorState.create({ schema: editorSchema, doc: paragraph(...children), plugins });
  return state.apply(state.tr.setSelection(TextSelection.create(state.doc, 1 + caret)));
}

const cleanup: Array<() => void> = [];

afterEach(() => {
  while (cleanup.length > 0) {
    cleanup.pop()?.();
  }
});

function makeEditor(
  listTags: (dbPath: string) => Promise<TagEntryDto[]>,
  options: { debounceMs?: number } = {},
): { view: EditorView; controller: TagCompletionController } {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const controller = createTagPlugin({
    dbPath: '/vault.db',
    api: { listTags },
    debounceMs: options.debounceMs ?? 5,
  });
  const view = new EditorView(host, { state: stateAt('', 0, [controller.plugin]) });
  view.focus();
  cleanup.push(() => {
    view.destroy();
    host.remove();
  });
  return { view, controller };
}

function press(view: EditorView, key: string): void {
  view.dom.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
}

/* -------------------------------------------------------------------------- */
/* Pure helpers                                                                */
/* -------------------------------------------------------------------------- */

describe('tagCompletionTargetAt', () => {
  it('finds a # fragment at the start of a block', () => {
    expect(tagCompletionTargetAt(stateAt('#工'))).toEqual({ from: 1, to: 3, query: '工' });
  });

  it('finds a hierarchical query after whitespace', () => {
    const text = '前 #work/pr';
    const target = tagCompletionTargetAt(stateAt(text));
    expect(target?.query).toBe('work/pr');
    expect(target?.from).toBe(1 + 2); // after `前 ` (two text offsets)
    expect(target?.to).toBe(1 + text.length);
  });

  it('reports an empty query right after the hash', () => {
    expect(tagCompletionTargetAt(stateAt(' #', 2))).toEqual({ from: 2, to: 3, query: '' });
  });

  it('ignores a hash glued to a preceding word or in a URL', () => {
    expect(tagCompletionTargetAt(stateAt('x#tag'))).toBeNull();
    expect(tagCompletionTargetAt(stateAt('https://a.com/#frag'))).toBeNull();
    expect(tagCompletionTargetAt(stateAt('##heading'))).toBeNull();
  });

  it('ignores a fragment followed by whitespace', () => {
    expect(tagCompletionTargetAt(stateAt('#a b'))).toBeNull();
  });

  it('ignores a non-empty selection', () => {
    const state = stateAt('#tag');
    const withRange = state.apply(state.tr.setSelection(TextSelection.create(state.doc, 1, 4)));
    expect(tagCompletionTargetAt(withRange)).toBeNull();
  });

  it('ignores a code block', () => {
    const doc = editorSchema.node('doc', null, [
      editorSchema.node('code_block', null, [editorSchema.text('#tag')]),
    ]);
    const state = EditorState.create({ schema: editorSchema, doc });
    const atEnd = state.apply(
      state.tr.setSelection(TextSelection.create(state.doc, state.doc.content.size - 1)),
    );
    expect(tagCompletionTargetAt(atEnd)).toBeNull();
  });

  it('ignores a caret inside an inline code mark', () => {
    const codeMark = editorSchema.marks.code.create();
    const doc = editorSchema.node('doc', null, [
      editorSchema.node('paragraph', null, [editorSchema.text('#tag', [codeMark])]),
    ]);
    const state = EditorState.create({ schema: editorSchema, doc });
    const atEnd = state.apply(
      state.tr.setSelection(TextSelection.create(state.doc, state.doc.content.size - 1)),
    );
    expect(tagCompletionTargetAt(atEnd)).toBeNull();
  });
});

describe('filterTagCompletions', () => {
  it('keeps catalogue order for an empty query', () => {
    expect(filterTagCompletions(ENTRIES, '').map((entry) => entry.path)).toEqual([
      'work',
      'work/projects',
      'life',
    ]);
  });

  it('ranks name prefixes before path prefixes', () => {
    expect(filterTagCompletions(ENTRIES, 'wor').map((entry) => entry.path)).toEqual([
      'work',
      'work/projects',
    ]);
  });

  it('matches a nested name and drops unrelated tags', () => {
    expect(filterTagCompletions(ENTRIES, 'proj').map((entry) => entry.path)).toEqual([
      'work/projects',
    ]);
    expect(filterTagCompletions(ENTRIES, 'zzz')).toHaveLength(0);
  });
});

describe('tagCompletionTransaction', () => {
  it('replaces the fragment with the tag and a trailing space', () => {
    const state = stateAt('前 #wo');
    const target = tagCompletionTargetAt(state)!;
    const next = state.apply(tagCompletionTransaction(state, target, 'work/projects'));
    expect(next.doc.textContent).toBe('前 #work/projects ');
    expect(next.selection.from).toBe(1 + '前 #work/projects '.length);
    expect(next.selection.empty).toBe(true);
  });
});

/* -------------------------------------------------------------------------- */
/* Plugin behaviour (real EditorView)                                          */
/* -------------------------------------------------------------------------- */

describe('tag autocomplete plugin', () => {
  it('loads the catalogue and opens the popup after #', async () => {
    const listTags = vi.fn(async () => ENTRIES);
    const { view, controller } = makeEditor(listTags);

    view.dispatch(view.state.tr.insertText('#'));
    await vi.waitFor(() => expect(controller.snapshot().open).toBe(true));
    expect(listTags).toHaveBeenCalledTimes(1);
    expect(listTags.mock.calls[0]).toEqual(['/vault.db']);
    expect(controller.snapshot().items.map((item) => item.path)).toEqual([
      'work',
      'work/projects',
      'life',
    ]);
  });

  it('filters from the cached catalogue without refetching', async () => {
    const listTags = vi.fn(async () => ENTRIES);
    const { view, controller } = makeEditor(listTags);

    view.dispatch(view.state.tr.insertText('#'));
    await vi.waitFor(() => expect(controller.snapshot().open).toBe(true));
    view.dispatch(view.state.tr.insertText('w'));
    await vi.waitFor(() =>
      expect(controller.snapshot().items.map((item) => item.path)).toEqual([
        'work',
        'work/projects',
      ]),
    );
    expect(listTags).toHaveBeenCalledTimes(1);
  });

  it('inserts the active candidate on Enter with a trailing space', async () => {
    const listTags = vi.fn(async () => ENTRIES);
    const { view, controller } = makeEditor(listTags);

    view.dispatch(view.state.tr.insertText('#wo'));
    await vi.waitFor(() => expect(controller.snapshot().open).toBe(true));
    press(view, 'Enter');

    expect(view.state.doc.textContent).toBe('#work ');
    expect(controller.snapshot().open).toBe(false);
  });

  it('moves the selection with the arrow keys', async () => {
    const listTags = vi.fn(async () => ENTRIES);
    const { view, controller } = makeEditor(listTags);

    view.dispatch(view.state.tr.insertText('#wo'));
    await vi.waitFor(() => expect(controller.snapshot().open).toBe(true));
    expect(controller.snapshot().items.map((item) => item.path)).toEqual(['work', 'work/projects']);

    press(view, 'ArrowDown');
    expect(controller.snapshot().active).toBe(1);
    press(view, 'Enter');
    expect(view.state.doc.textContent).toBe('#work/projects ');
  });

  it('dismisses with Escape and reopens once the query changes', async () => {
    const listTags = vi.fn(async () => ENTRIES);
    const { view, controller } = makeEditor(listTags);

    view.dispatch(view.state.tr.insertText('#w'));
    await vi.waitFor(() => expect(controller.snapshot().open).toBe(true));

    press(view, 'Escape');
    expect(controller.snapshot().open).toBe(false);
    expect(view.state.doc.textContent).toBe('#w');

    view.dispatch(view.state.tr.insertText('o'));
    await vi.waitFor(() => expect(controller.snapshot().open).toBe(true));
    expect(listTags).toHaveBeenCalledTimes(1);
  });

  it('stays closed when the catalogue is empty', async () => {
    const listTags = vi.fn(async () => [] as TagEntryDto[]);
    const { view, controller } = makeEditor(listTags);

    view.dispatch(view.state.tr.insertText('#x'));
    await vi.waitFor(() => expect(listTags).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(controller.snapshot().open).toBe(false);
    expect(controller.snapshot().items).toHaveLength(0);
  });

  it('leaves Enter/Escape alone while an IME is composing', async () => {
    const listTags = vi.fn(async () => ENTRIES);
    const { view, controller } = makeEditor(listTags);

    view.dispatch(view.state.tr.insertText('#w'));
    await vi.waitFor(() => expect(controller.snapshot().open).toBe(true));

    view.dom.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true, cancelable: true }),
    );
    expect(view.state.doc.textContent).toBe('#w');
    expect(controller.snapshot().open).toBe(true);
  });
});

/* -------------------------------------------------------------------------- */
/* Editor integration (real component)                                         */
/* -------------------------------------------------------------------------- */

describe('Editor # completion', () => {
  it('shows candidates for # and inserts the chosen tag on Enter', async () => {
    const listTags = vi.fn(async () => ENTRIES);

    const target = document.createElement('div');
    document.body.appendChild(target);
    const instance = mount(Editor as never, {
      target,
      props: {
        initialDoc: paragraph(),
        dbPath: '/vault.db',
        tagApi: { listTags },
      } as never,
    });
    flushSync();
    cleanup.push(() => {
      unmount(instance);
      target.remove();
    });

    // Wait for BOTH lazy plugins (link + tag). Each dynamic import resolves
    // independently and reconfigures the editor's plugin list; ProseMirror
    // destroys and re-creates every plugin view on a reconfigure, and a view's
    // `destroy()` clears its pending debounce timer. If the link import lands
    // after we type `#`, it would wipe the tag plugin's scheduled request and
    // the popup would never open (full-suite only race). Waiting for both
    // ready markers first means no reconfigure can happen afterwards.
    await vi.waitFor(
      () => {
        expect(target.querySelector('[data-tagready="true"]')).not.toBeNull();
        expect(target.querySelector('[data-linkready="true"]')).not.toBeNull();
      },
      { timeout: 30000 },
    );

    // Deterministic completion. The plugin debounces the catalogue request by
    // `DEFAULT_DEBOUNCE_MS`, then resolves `listTags` on a microtask and
    // dispatches the candidates into the editor, after which React renders the
    // popup. Racing a wall-clock `vi.waitFor` against that timer flaked under
    // full-suite load, so fake timers must be installed *before* the insert (so
    // the plugin's debounce timer is fake), then we advance it and flush the
    // microtask + React render ourselves — the assertion never waits on real
    // time. `finally` restores real timers even if the advance throws.
    vi.useFakeTimers();
    try {
      (instance as unknown as { insertPlainText: (text: string) => void }).insertPlainText('#');
      flushSync();
      await vi.advanceTimersByTimeAsync(DEFAULT_DEBOUNCE_MS);
      await Promise.resolve();
      await Promise.resolve();
      flushSync();
    } finally {
      vi.useRealTimers();
    }
    flushSync();

    await vi.waitFor(() => {
      const options = Array.from(target.querySelectorAll('[data-tag-path]'));
      expect(options.length).toBe(3);
      expect(options[0]?.textContent).toContain('work');
    }, { timeout: 2000 });

    const surface = target.querySelector<HTMLElement>('.ProseMirror');
    expect(surface).not.toBeNull();
    surface!.focus();
    flushSync(() => {
      surface!.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }),
      );
    });
    await tick();

    expect(surface!.textContent).toContain('#work ');
    expect(target.querySelector('.znote-tag-menu')).toBeNull();
    expect(listTags).toHaveBeenCalledWith('/vault.db');
  }, 60000);
});
