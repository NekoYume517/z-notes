/**
 * Wiki-link autocomplete + hover helpers (N76).
 *
 * Pure helpers are tested against real `EditorState`s; the plugin is exercised
 * through a real `EditorView` (jsdom) so debouncing, the request race guard and
 * the key handling all run for real. The last block mounts the actual
 * `Editor.svelte` and walks the whole wiring: type `[[` → candidates appear →
 * Enter inserts `[[Title]]`.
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

// @ts-expect-error -- file-path import of the package's client entry
import { flushSync, mount, tick, unmount } from '../../../../node_modules/svelte/src/index-client.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Node as PMNode } from 'prosemirror-model';
import { history, undo } from 'prosemirror-history';
import {
  EditorState,
  TextSelection,
  type Plugin,
} from 'prosemirror-state';
import { EditorView } from 'prosemirror-view';

import type { LinkCompletionDto } from '../../ipc/bindings';
import type { LinksApi } from '../links/linksApi';
import Editor from './Editor.svelte';
import {
  completionTargetAt,
  completionTransaction,
  createLinkPlugin,
  linkTarget,
  suggestionKeyAction,
  wikiLinkAt,
  wikiLinkSpan,
  type LinkCompletionController,
} from './linkPlugin';
import { editorSchema } from './schema';

/* -------------------------------------------------------------------------- */
/* Helpers                                                                     */
/* -------------------------------------------------------------------------- */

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
  completeLinks: LinksApi['completeLinks'],
  options: { debounceMs?: number } = {},
): { view: EditorView; controller: LinkCompletionController } {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const controller = createLinkPlugin({
    dbPath: '/vault.db',
    api: { completeLinks },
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

function linksApiStub(overrides: Partial<LinksApi>): LinksApi {
  return {
    listBacklinks: async () => [],
    listUnresolvedLinks: async () => [],
    completeLinks: async () => [],
    retargetLinks: async () => 0,
    notePreview: async () => ({ id: 0, title: '', excerpt: '' }),
    ...overrides,
  };
}

/* -------------------------------------------------------------------------- */
/* Pure helpers                                                                */
/* -------------------------------------------------------------------------- */

describe('completionTargetAt', () => {
  it('finds an open fragment at the caret', () => {
    const state = stateAt('参见 [[项');
    expect(completionTargetAt(state)).toEqual({ from: 4, to: 7, query: '项' });
  });

  it('reports an empty query right after the brackets', () => {
    expect(completionTargetAt(stateAt('[[', 2))).toEqual({ from: 1, to: 3, query: '' });
  });

  it('ignores a closed link and a new line', () => {
    expect(completionTargetAt(stateAt('参见 [[项目]] 之后'))).toBeNull();
  });

  it('ignores a non-empty selection', () => {
    const state = stateAt('[[项目');
    const withRange = state.apply(
      state.tr.setSelection(TextSelection.create(state.doc, 1, 4)),
    );
    expect(completionTargetAt(withRange)).toBeNull();
  });

  it('ignores a code block', () => {
    const doc = editorSchema.node('doc', null, [
      editorSchema.node('code_block', null, [editorSchema.text('[[项')]),
    ]);
    const state = EditorState.create({ schema: editorSchema, doc });
    const atEnd = state.apply(
      state.tr.setSelection(TextSelection.create(state.doc, state.doc.content.size - 1)),
    );
    expect(completionTargetAt(atEnd)).toBeNull();
  });
});

describe('completionTransaction', () => {
  it('replaces the fragment and parks the caret after the link', () => {
    const state = stateAt('参见 [[项');
    const target = completionTargetAt(state);
    expect(target).not.toBeNull();
    const tr = completionTransaction(state, target!, '项目计划');
    expect(tr.doc.textContent).toBe('参见 [[项目计划]]');
    const next = state.apply(tr);
    expect(next.selection.empty).toBe(true);
    expect(next.selection.from).toBe(4 + '[[项目计划]]'.length);
    // Everything after the caret is untouched.
    expect(next.doc.textContent).toBe('参见 [[项目计划]]');
  });

  it('undoes as a single step (history stays intact)', () => {
    let state = stateAt('参见 [[项', 6, [history()]);
    const target = completionTargetAt(state)!;
    state = state.apply(completionTransaction(state, target, '项目计划'));
    expect(state.doc.textContent).toBe('参见 [[项目计划]]');

    let undid = false;
    undo(state, (tr) => {
      state = state.apply(tr);
      undid = true;
    });
    expect(undid).toBe(true);
    expect(state.doc.textContent).toBe('参见 [[项');
  });
});

describe('wikiLinkSpan / linkTarget', () => {
  it('finds the span containing an offset', () => {
    const span = wikiLinkSpan('前 [[项目|别名]] 后', 6);
    expect(span).toEqual({ inner: '项目|别名', start: 2, end: 11 });
    expect(linkTarget(span!.inner)).toBe('项目');
  });

  it('drops aliases and heading anchors from the target', () => {
    expect(linkTarget('项目#小节')).toBe('项目');
    expect(linkTarget('项目|别名#小节')).toBe('项目');
  });

  it('accepts embeds (![[…]]) and rejects broken or spanning spans', () => {
    expect(wikiLinkSpan('![[图片]]', 3)).toEqual({ inner: '图片', start: 1, end: 7 });
    expect(wikiLinkSpan('前 [[项目', 5)).toBeNull();
    expect(wikiLinkSpan('前 [[项目]] 后', 0)).toBeNull();
    expect(wikiLinkSpan('a [[x\ny]]', 4)).toBeNull();
  });
});

describe('wikiLinkAt', () => {
  it('maps a document position to the surrounding link', () => {
    const state = stateAt('见 [[项目计划]] 尾');
    const hit = wikiLinkAt(state, 1 + 6);
    expect(hit).toEqual({ inner: '项目计划', title: '项目计划', from: 3, to: 11 });
  });

  it('returns null outside a link', () => {
    const state = stateAt('见 [[项目计划]] 尾');
    expect(wikiLinkAt(state, 1)).toBeNull();
    expect(wikiLinkAt(state, state.doc.content.size)).toBeNull();
  });
});

describe('suggestionKeyAction', () => {
  it('maps navigation keys only while open', () => {
    expect(suggestionKeyAction('ArrowDown', true)).toBe('next');
    expect(suggestionKeyAction('ArrowUp', true)).toBe('prev');
    expect(suggestionKeyAction('Enter', true)).toBe('accept');
    expect(suggestionKeyAction('Tab', true)).toBe('accept');
    expect(suggestionKeyAction('Escape', true)).toBe('dismiss');
    expect(suggestionKeyAction('ArrowDown', false)).toBeNull();
    expect(suggestionKeyAction('a', true)).toBeNull();
  });
});

/* -------------------------------------------------------------------------- */
/* Plugin behaviour (real EditorView)                                          */
/* -------------------------------------------------------------------------- */

describe('link autocomplete plugin', () => {
  it('requests candidates after [[ and opens the popup', async () => {
    const completeLinks = vi.fn(async () => [
      { note_id: 3, title: '项目日志' },
      { note_id: 2, title: '项目计划' },
    ]);
    const { view, controller } = makeEditor(completeLinks);

    view.dispatch(view.state.tr.insertText('[['));

    await vi.waitFor(() => expect(controller.snapshot().open).toBe(true));
    expect(completeLinks).toHaveBeenCalledTimes(1);
    expect(completeLinks.mock.calls[0]).toEqual(['/vault.db', '', 8]);
    expect(controller.snapshot().items).toHaveLength(2);
  });

  it('inserts the active candidate on Enter and closes the popup', async () => {
    const completeLinks = vi.fn(async () => [{ note_id: 42, title: '项目计划' }]);
    const { view, controller } = makeEditor(completeLinks);

    view.dispatch(view.state.tr.insertText('[[项'));
    await vi.waitFor(() => expect(controller.snapshot().open).toBe(true));

    press(view, 'Enter');

    expect(view.state.doc.textContent).toBe('[[项目计划]]');
    expect(view.state.selection.from).toBe(1 + '[[项目计划]]'.length);
    expect(controller.snapshot().open).toBe(false);
  });

  it('moves the selection with the arrow keys', async () => {
    const completeLinks = vi.fn(async () => [
      { note_id: 1, title: 'alpha' },
      { note_id: 2, title: 'beta' },
    ]);
    const { view, controller } = makeEditor(completeLinks);

    // "be" ranks beta first, alpha second — deterministic order.
    view.dispatch(view.state.tr.insertText('[[be'));
    await vi.waitFor(() => expect(controller.snapshot().open).toBe(true));
    expect(controller.snapshot().items.map((item) => item.title)).toEqual(['beta', 'alpha']);

    press(view, 'ArrowDown');
    expect(controller.snapshot().active).toBe(1);
    press(view, 'Enter');

    expect(view.state.doc.textContent).toBe('[[alpha]]');
  });

  it('dismisses with Escape and reopens once the query changes', async () => {
    const completeLinks = vi.fn(
      async (_dbPath: string, _query: string, _limit: number) => [
        { note_id: 7, title: '项目计划' },
      ],
    );
    const { view, controller } = makeEditor(completeLinks);

    view.dispatch(view.state.tr.insertText('[[x'));
    await vi.waitFor(() => expect(controller.snapshot().open).toBe(true));

    press(view, 'Escape');
    expect(controller.snapshot().open).toBe(false);
    expect(view.state.doc.textContent).toBe('[[x');

    // Typing continues the query, so the menu reopens for the new one.
    view.dispatch(view.state.tr.insertText('y'));
    await vi.waitFor(() => expect(controller.snapshot().open).toBe(true));
    expect(completeLinks.mock.calls.at(-1)?.[1]).toBe('xy');
  });

  it('leaves Enter/Escape alone while an IME is composing', async () => {
    const completeLinks = vi.fn(async () => [{ note_id: 42, title: '项目计划' }]);
    const { view, controller } = makeEditor(completeLinks);

    view.dispatch(view.state.tr.insertText('[[项'));
    await vi.waitFor(() => expect(controller.snapshot().open).toBe(true));

    view.dom.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true, cancelable: true }),
    );

    expect(view.state.doc.textContent).toBe('[[项');
    expect(controller.snapshot().open).toBe(true);
  });

  it('stays closed when no candidates match', async () => {
    const completeLinks = vi.fn(async () => []);
    const { view, controller } = makeEditor(completeLinks);

    view.dispatch(view.state.tr.insertText('[[nothing'));
    await vi.waitFor(() => expect(completeLinks).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(controller.snapshot().open).toBe(false);
    expect(controller.snapshot().items).toHaveLength(0);
  });

  it('debounces keystrokes into one request', async () => {
    const completeLinks = vi.fn(async (_dbPath: string, _query: string, _limit: number) => []);
    const { view } = makeEditor(completeLinks, { debounceMs: 20 });

    view.dispatch(view.state.tr.insertText('[[a'));
    view.dispatch(view.state.tr.insertText('b'));

    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(completeLinks).toHaveBeenCalledTimes(1);
    expect(completeLinks.mock.calls[0][1]).toBe('ab');
  });

  it('resolves a wiki-link title to a note id for the hover preview', async () => {
    const completeLinks = vi.fn(async (_dbPath: string, _query: string, _limit: number) => [
      { note_id: 9, title: '项目计划' },
    ]);
    const controller = createLinkPlugin({ dbPath: '/vault.db', api: { completeLinks } });

    await expect(controller.resolveTitle('项目计划')).resolves.toBe(9);
    await expect(controller.resolveTitle('不存在')).resolves.toBeNull();
    // A cached exact hit does not hit the backend again.
    await expect(controller.resolveTitle('项目计划')).resolves.toBe(9);
    expect(completeLinks).toHaveBeenCalledTimes(2);
  });

  it('drops a stale response that resolves after a newer query', async () => {
    const pending: Array<{
      query: string;
      resolve: (items: LinkCompletionDto[]) => void;
    }> = [];
    const completeLinks = vi.fn(
      (_dbPath: string, query: string, _limit: number) =>
        new Promise<LinkCompletionDto[]>((resolve) => {
          pending.push({ query, resolve });
        }),
    );
    const { view, controller } = makeEditor(completeLinks, { debounceMs: 0 });

    view.dispatch(view.state.tr.insertText('[[a'));
    await vi.waitFor(() => expect(pending).toHaveLength(1));
    view.dispatch(view.state.tr.insertText('b'));
    await vi.waitFor(() => expect(pending).toHaveLength(2));
    expect(pending.map((call) => call.query)).toEqual(['a', 'ab']);

    pending[1].resolve([{ note_id: 2, title: 'ab hit' }]);
    await vi.waitFor(() => expect(controller.snapshot().items[0]?.title).toBe('ab hit'));

    // The older request lands afterwards and must be ignored.
    pending[0].resolve([{ note_id: 1, title: 'a hit' }]);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(controller.snapshot().items.map((item) => item.title)).toEqual(['ab hit']);
  });
});

/* -------------------------------------------------------------------------- */
/* Editor integration (real component)                                         */
/* -------------------------------------------------------------------------- */

describe('Editor [[ completion', () => {
  it('shows candidates for [[ and inserts the chosen title on Enter', async () => {
    const completeLinks = vi.fn(async () => [{ note_id: 42, title: '项目计划' }]);
    const api = linksApiStub({ completeLinks });

    const target = document.createElement('div');
    document.body.appendChild(target);
    const instance = mount(Editor as never, {
      target,
      props: {
        initialDoc: paragraph(),
        dbPath: '/vault.db',
        linkApi: api,
      } as never,
    });
    flushSync();
    cleanup.push(() => {
      unmount(instance);
      target.remove();
    });

    await vi.waitFor(() =>
      expect(target.querySelector('[data-linkready="true"]')).not.toBeNull(),
    );

    (instance as unknown as { insertPlainText: (text: string) => void }).insertPlainText('[[');
    flushSync();

    await vi.waitFor(() => {
      const options = Array.from(target.querySelectorAll('[role="option"]'));
      expect(options).toHaveLength(1);
      expect(options[0]?.textContent).toBe('项目计划');
    });

    const surface = target.querySelector<HTMLElement>('.ProseMirror');
    expect(surface).not.toBeNull();
    surface!.focus();
    flushSync(() => {
      surface!.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }),
      );
    });
    await tick();

    expect(surface!.textContent).toContain('[[项目计划]]');
    expect(target.querySelector('.znote-link-menu')).toBeNull();
    expect(completeLinks).toHaveBeenCalledWith('/vault.db', '', 8);
  });
});
