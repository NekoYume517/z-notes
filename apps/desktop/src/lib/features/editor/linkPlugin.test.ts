/**
 * Wiki-link autocomplete + hover helpers (N76).
 *
 * Pure helpers are tested against real `EditorState`s; the plugin is exercised
 * through a real `EditorView` (jsdom) so debouncing, the request race guard and
 * the key handling all run for real. The last block mounts the actual
 * `Editor.svelte` and walks the whole wiring: type `[[` → candidates appear →
 * Enter inserts `[[Title]]`.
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
import { history, undo } from 'prosemirror-history';
import {
  EditorState,
  TextSelection,
  type Plugin,
} from 'prosemirror-state';
import { EditorView } from 'prosemirror-view';

import type { LinkCompletionDto } from '../../ipc/bindings';
import type { LinksApi } from '../links/linksApi';
import Editor from './Editor';
import {
  completionTargetAt,
  completionTransaction,
  createLinkPlugin,
  DEFAULT_DEBOUNCE_MS,
  linkTarget,
  sanitizeLinkTitle,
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

  it('consumes a run of opening brackets so no unclosed [[ is left behind', () => {
    // `[[[[` must be replaced as a whole: keeping only the last `[[` would
    // leave `[[[[T]]` behind.
    expect(completionTargetAt(stateAt('[[[['))).toEqual({ from: 1, to: 5, query: '' });
  });

  it('keeps a leading embed marker when consuming the bracket run', () => {
    expect(completionTargetAt(stateAt('![[[['))).toEqual({ from: 2, to: 6, query: '' });
  });

  it('does not swallow unrelated text before the trigger', () => {
    expect(completionTargetAt(stateAt('[[A[['))).toEqual({ from: 4, to: 6, query: '' });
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

  it('sanitises a dirty title so the inserted link cannot be broken', () => {
    const state = stateAt('参见 [[项');
    const target = completionTargetAt(state)!;
    const next = state.apply(completionTransaction(state, target, '项目]]计划\n续'));
    expect(next.doc.textContent).toBe('参见 [[项目 计划 续]]');
    expect(next.doc.textContent).not.toContain(']]计划');
  });

  it('creates a wiki_embed atom when the trigger follows a leading !', () => {
    const state = stateAt('![[项');
    const target = completionTargetAt(state)!;
    const next = state.apply(completionTransaction(state, target, '项目计划'));
    const embed = next.doc.firstChild?.firstChild;
    expect(embed?.type.name).toBe('wiki_embed');
    expect(embed?.attrs.raw).toBe('![[项目计划]]');
    expect(next.doc.firstChild?.childCount).toBe(1);
    expect(next.selection.from).toBe(2);
  });
});

describe('sanitizeLinkTitle', () => {
  it('removes closing brackets and flattens line breaks', () => {
    expect(sanitizeLinkTitle('A]]B')).toBe('A B');
    expect(sanitizeLinkTitle('A\nB\r\nC')).toBe('A B C');
    expect(sanitizeLinkTitle('  A\t\tB  ')).toBe('A B');
  });

  it('removes nested openers as well (they also break the span scan)', () => {
    expect(sanitizeLinkTitle('A[[B')).toBe('A B');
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

  it('does not match the offsets immediately adjacent to a span', () => {
    // `见 [[项目计划]] 尾`: span covers offsets [4, 8] (payload), start 2, end 10.
    const text = '见 [[项目计划]] 尾';
    const span = wikiLinkSpan(text, 6)!;
    expect(span).toEqual({ inner: '项目计划', start: 2, end: 10 });
    // Just before the opener and the character right after the closer are not
    // part of the link (the character at `start - 1` is a space, `end` is a
    // space as well).
    expect(wikiLinkSpan(text, span.start - 1)).toBeNull();
    expect(wikiLinkSpan(text, span.end)).toBeNull();
    // Positive control: an offset inside the payload is a hit.
    expect(wikiLinkSpan(text, span.start + 2)).not.toBeNull();
  });
});

describe('wikiLinkAt', () => {
  it('maps a document position to the surrounding link', () => {
    const state = stateAt('见 [[项目计划]] 尾');
    const hit = wikiLinkAt(state, 1 + 6);
    expect(hit).toEqual({
      inner: '项目计划',
      title: '项目计划',
      alias: null,
      heading: null,
      block: null,
      embed: false,
      from: 3,
      to: 11,
    });
  });

  it('parses alias, heading and block anchors from a link payload', () => {
    const text = '见 [[项目计划#里程碑|显示名]] 尾';
    const state = stateAt(text);
    const hit = wikiLinkAt(state, 1 + 8)!;
    expect(hit.title).toBe('项目计划');
    expect(hit.heading).toBe('里程碑');
    expect(hit.alias).toBe('显示名');
    expect(hit.block).toBeNull();

    const blockState = stateAt('见 [[项目计划#^abc123]] 尾');
    const blockHit = wikiLinkAt(blockState, 1 + 8)!;
    expect(blockHit.title).toBe('项目计划');
    expect(blockHit.heading).toBeNull();
    expect(blockHit.block).toBe('abc123');
  });

  it('marks embeds and ignores wiki-like text inside code marks', () => {
    const embedState = stateAt('![[图片]]');
    const embedHit = wikiLinkAt(embedState, 1 + 4)!;
    expect(embedHit.embed).toBe(true);
    expect(embedHit.title).toBe('图片');

    const doc = editorSchema.node('doc', null, [
      editorSchema.node('paragraph', null, [
        editorSchema.text('[[项目]]', [editorSchema.marks.code.create()]),
      ]),
    ]);
    const codeState = EditorState.create({ schema: editorSchema, doc });
    expect(wikiLinkAt(codeState, 1 + 3)).toBeNull();
  });

  it('returns null outside a link', () => {
    const state = stateAt('见 [[项目计划]] 尾');
    expect(wikiLinkAt(state, 1)).toBeNull();
    expect(wikiLinkAt(state, state.doc.content.size)).toBeNull();
  });

  it('does not match at document positions adjacent to the span boundaries', () => {
    const text = '见 [[项目计划]] 尾';
    const state = stateAt(text);
    const span = wikiLinkSpan(text, 6)!;
    expect(span).toEqual({ inner: '项目计划', start: 2, end: 10 });
    // Paragraph content starts at document position 1, so a textblock offset `o`
    // maps to document position `1 + o`.
    expect(wikiLinkAt(state, 1 + (span.start - 1))).toBeNull(); // one before the opener
    expect(wikiLinkAt(state, 1 + span.end)).toBeNull(); // just past the closer
    // Positive control: a position within the payload resolves to the link.
    expect(wikiLinkAt(state, 1 + span.start + 2)).not.toBeNull();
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

  it('ignores keys during, and just after, an IME composition', async () => {
    const completeLinks = vi.fn(async () => [{ note_id: 42, title: '项目计划' }]);
    const { view, controller } = makeEditor(completeLinks);

    view.dispatch(view.state.tr.insertText('[[项'));
    await vi.waitFor(() => expect(controller.snapshot().open).toBe(true));

    // Composition in progress: Enter belongs to the input method.
    view.dom.dispatchEvent(new CompositionEvent('compositionstart'));
    press(view, 'Enter');
    expect(view.state.doc.textContent).toBe('[[项');
    expect(controller.snapshot().open).toBe(true);

    // WebKit ends the composition and reports the next keys as not composing.
    // During the grace period the popup must not react — and the key must not
    // fall through to the editor either (that would insert a newline or move
    // the caret right after the committed text).
    view.dom.dispatchEvent(new CompositionEvent('compositionend'));
    press(view, 'ArrowDown');
    expect(controller.snapshot().active).toBe(0);
    press(view, 'Enter');
    expect(view.state.doc.textContent).toBe('[[项');
    expect(controller.snapshot().open).toBe(true);

    // Once the grace period (and ProseMirror's own 200 ms Safari composition
    // guard in jsdom) is over, Enter accepts as usual.
    await new Promise((resolve) => setTimeout(resolve, 250));
    press(view, 'Enter');
    expect(view.state.doc.textContent).toBe('[[项目计划]]');
  });

  it('ignores the legacy keyCode 229 IME signal', async () => {
    const completeLinks = vi.fn(async () => [{ note_id: 42, title: '项目计划' }]);
    const { view, controller } = makeEditor(completeLinks);

    view.dispatch(view.state.tr.insertText('[[项'));
    await vi.waitFor(() => expect(controller.snapshot().open).toBe(true));

    const event = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
    Object.defineProperty(event, 'keyCode', { value: 229 });
    view.dom.dispatchEvent(event);

    expect(view.state.doc.textContent).toBe('[[项');
    expect(controller.snapshot().open).toBe(true);
  });

  it('inserts a sanitised title for a candidate that contains ]] or a newline', async () => {
    const completeLinks = vi.fn(async () => [{ note_id: 5, title: 'A]]B\nC' }]);
    const { view, controller } = makeEditor(completeLinks);

    view.dispatch(view.state.tr.insertText('[[A'));
    await vi.waitFor(() => expect(controller.snapshot().open).toBe(true));

    press(view, 'Enter');

    expect(view.state.doc.textContent).toBe('[[A B C]]');
  });

  it('replaces the whole [[ run when accepting, leaving a closed link', async () => {
    const completeLinks = vi.fn(async () => [{ note_id: 42, title: '项目计划' }]);
    const { view, controller } = makeEditor(completeLinks);

    view.dispatch(view.state.tr.insertText('[[[['));
    await vi.waitFor(() => expect(controller.snapshot().open).toBe(true));

    press(view, 'Enter');

    expect(view.state.doc.textContent).toBe('[[项目计划]]');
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

    // Wait for BOTH lazy plugins (link + tag). Each dynamic import resolves
    // independently and reconfigures the editor's plugin list; ProseMirror
    // destroys and re-creates every plugin view on a reconfigure, and a view's
    // `destroy()` clears its pending debounce timer. If the tag import lands
    // after we type `[[`, it would wipe the link plugin's scheduled request and
    // the popup would never open (full-suite only race). Waiting for both
    // ready markers first means no reconfigure can happen afterwards.
    await vi.waitFor(
      () => {
        expect(target.querySelector('[data-linkready="true"]')).not.toBeNull();
        expect(target.querySelector('[data-tagready="true"]')).not.toBeNull();
      },
      { timeout: 30000 },
    );

    // Deterministic completion. The plugin debounces the candidate request by
    // `DEFAULT_DEBOUNCE_MS`, then hands the results back on a microtask that
    // dispatches them into the editor, after which Svelte flushes the popup into
    // the DOM. Racing a wall-clock `vi.waitFor` against that timer is what
    // flaked under full-suite load (the 1s poll occasionally lost to the debounce
    // plus the render flush). Fake timers must be installed *before* the insert
    // so the plugin's debounce timer is itself fake, then we advance it and flush
    // the microtask ourselves — the assertion never depends on machine speed.
    vi.useFakeTimers();
    try {
      (instance as unknown as { insertPlainText: (text: string) => void }).insertPlainText('[[');
      flushSync();
      await vi.advanceTimersByTimeAsync(DEFAULT_DEBOUNCE_MS);
      await Promise.resolve();
      await Promise.resolve();
      flushSync();
    } finally {
      vi.useRealTimers();
    }
    flushSync();

    await vi.waitFor(() => expect(target.querySelector('[role="option"]')).not.toBeNull(), {
      timeout: 5000,
    });
    const options = Array.from(target.querySelectorAll('[role="option"]'));
    expect(options).toHaveLength(1);
    expect(options[0]?.textContent).toBe('项目计划');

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
  }, 60000);
});

/* -------------------------------------------------------------------------- */
/* Editor hover preview (real mount + real mousemove)                          */
/* -------------------------------------------------------------------------- */

/**
 * The wiki link `[[项目计划]]` in `前 [[项目计划]] 后` (text offsets 2–10).
 * `linkPos` is a document position inside it; `plainPos` is on `前`.
 */
const HOVER_DOC = '前 [[项目计划]] 后';
const LINK_POS = 1 + 5;
const PLAIN_POS = 1;

describe('Editor hover preview', () => {
  // jsdom has no layout engine, so `posAtCoords` cannot resolve an element from
  // coordinates. The pointer's document position (and its `inside` flag) are
  // therefore supplied by the test; everything after that (mousemove wiring,
  // hit test, timers, card and its handlers) is the real code under a real
  // mounted Editor.
  let pointerPos = PLAIN_POS;
  let pointerInside = PLAIN_POS;
  let posSpy: { mockRestore(): void } | null = null;

  function hoverApi(onopenlink?: (noteId: number) => void) {
    const completeLinks = vi.fn(async (_dbPath: string, _query: string) => [
      { note_id: 9, title: '项目计划' },
    ]);
    const api = linksApiStub({
      completeLinks,
      notePreview: async () => ({ id: 9, title: '项目计划', excerpt: '预览正文' }),
    });
    return { api, onopenlink };
  }

  async function mountHoverEditor(
    options: {
      withOpenLink?: boolean;
      /** Custom one-paragraph text (defaults to HOVER_DOC). */
      text?: string;
      /** Override the links backend. */
      api?: LinksApi;
    } = {},
  ) {
    pointerPos = PLAIN_POS;
    pointerInside = PLAIN_POS;
    posSpy = vi.spyOn(EditorView.prototype, 'posAtCoords').mockImplementation(() => ({
      pos: pointerPos,
      inside: pointerInside,
      affinity: 0,
    }));
    cleanup.push(() => {
      posSpy?.mockRestore();
      posSpy = null;
    });

    const opened: number[] = [];
    const api = options.api ?? hoverApi().api;
    const text = options.text ?? HOVER_DOC;
    const target = document.createElement('div');
    document.body.appendChild(target);
    const props: Record<string, unknown> = {
      initialDoc: editorSchema.node('doc', null, [
        editorSchema.node('paragraph', null, [editorSchema.text(text)]),
      ]),
      dbPath: '/vault.db',
      linkApi: api,
    };
    if (options.withOpenLink) {
      props.onopenlink = (noteId: number) => opened.push(noteId);
    }
    const instance = mount(Editor as never, { target, props: props as never });
    flushSync();
    cleanup.push(() => {
      unmount(instance);
      target.remove();
    });

    await vi.waitFor(
      () => expect(target.querySelector('[data-linkready="true"]')).not.toBeNull(),
      { timeout: 5000 },
    );
    const surface = target.querySelector<HTMLElement>('.ProseMirror');
    expect(surface).not.toBeNull();
    return { target, surface: surface!, opened };
  }

  /**
   * A real mousemove over the surface, resolving to `pos` via the stub.
   *
   * `inside` mirrors `posAtCoords`' `inside` field: a non-negative value means
   * the coordinates fall within a node of the document; `-1` means they land on
   * whitespace outside the content.
   */
  function move(surface: HTMLElement, pos: number, inside: number = pos): void {
    pointerPos = pos;
    pointerInside = inside;
    surface.dispatchEvent(
      new MouseEvent('mousemove', { bubbles: true, clientX: 10, clientY: 10 }),
    );
  }

  function hoverCard(target: HTMLElement): Element | null {
    return target.querySelector('.znote-link-hover');
  }

  /** Title currently rendered inside the hover card, if any. */
  function hoverTitle(target: HTMLElement): string | null {
    return target.querySelector('.znote-link-hover .title')?.textContent ?? null;
  }

  async function openHover(target: HTMLElement, surface: HTMLElement): Promise<Element> {
    move(surface, LINK_POS);
    await vi.waitFor(() => expect(hoverCard(target)).not.toBeNull(), { timeout: 3000 });
    return hoverCard(target)!;
  }

  it('opens after a 300 ms dwell when the pointer moves within a paragraph', async () => {
    const { target, surface } = await mountHoverEditor();

    move(surface, LINK_POS);
    // Not on the first mousemove: the 300 ms dwell has not elapsed yet.
    await new Promise((resolve) => setTimeout(resolve, 150));
    flushSync();
    expect(hoverCard(target)).toBeNull();

    await vi.waitFor(() => expect(hoverCard(target)).not.toBeNull(), { timeout: 3000 });
  });

  it('closes 200 ms after moving off the link while staying in the paragraph', async () => {
    const { target, surface } = await mountHoverEditor();
    await openHover(target, surface);

    // Horizontal move inside the same textblock: no mouseover/mouseout fires,
    // so only a hit-tested mousemove can close the card.
    move(surface, PLAIN_POS);
    await new Promise((resolve) => setTimeout(resolve, 100));
    flushSync();
    expect(hoverCard(target)).not.toBeNull();

    await vi.waitFor(() => expect(hoverCard(target)).toBeNull(), { timeout: 1500 });
  });

  it('keeps the card open while the pointer is on it', async () => {
    const { target, surface } = await mountHoverEditor();
    const card = await openHover(target, surface);

    // Leaving the editing surface starts the close grace; entering the card
    // (rendered beside it) cancels it.
    surface.dispatchEvent(new MouseEvent('mouseleave'));
    card.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));

    await new Promise((resolve) => setTimeout(resolve, 350));
    flushSync();
    expect(hoverCard(target)).not.toBeNull();
  });

  it('closes the card on scroll', async () => {
    const { target, surface } = await mountHoverEditor();
    await openHover(target, surface);

    const section = target.querySelector<HTMLElement>('.znote-surface');
    flushSync(() => section!.dispatchEvent(new Event('scroll')));
    await tick();
    flushSync();

    expect(hoverCard(target)).toBeNull();
  });

  it('tolerates a card click when onopenlink was not provided', async () => {
    const { target, surface } = await mountHoverEditor();
    const card = await openHover(target, surface);

    expect(() => {
      card.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      flushSync();
    }).not.toThrow();
    expect(hoverCard(target)).toBeNull();
  });

  it('opens the note through onopenlink when the card is clicked', async () => {
    const { target, surface, opened } = await mountHoverEditor({ withOpenLink: true });
    const card = await openHover(target, surface);

    card.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    flushSync();

    expect(opened).toEqual([9]);
    expect(hoverCard(target)).toBeNull();
  });

  it('resolves hover previews for links with a heading anchor and alias', async () => {
    const completeLinks = vi.fn(async (_dbPath: string, query: string) =>
      query === '项目计划' ? [{ note_id: 9, title: '项目计划' }] : [],
    );
    const api = linksApiStub({
      completeLinks,
      notePreview: async () => ({ id: 9, title: '项目计划', excerpt: '预览正文' }),
    });
    const { target, surface } = await mountHoverEditor({
      text: '看 [[项目计划#里程碑|显示名]] 尾',
      api,
    });

    // The token starts at text offset 2; a pointer inside resolves `项目计划`.
    move(surface, 1 + 8);
    await vi.waitFor(() => expect(hoverCard(target)).not.toBeNull(), { timeout: 3000 });
    expect(hoverTitle(target)).toBe('项目计划');
    expect(completeLinks).toHaveBeenCalledWith('/vault.db', '项目计划', 16);
  });

  it('shows a missing-note card for unresolved links and never navigates on click', async () => {
    const completeLinks = vi.fn(async () => []);
    const api = linksApiStub({ completeLinks });
    const { target, surface, opened } = await mountHoverEditor({
      text: '看 [[未创建]] 尾',
      api,
      withOpenLink: true,
    });

    move(surface, 1 + 5);
    await vi.waitFor(() => expect(target.querySelector('.znote-link-hover-missing')).not.toBeNull(), {
      timeout: 3000,
    });
    const card = target.querySelector('.znote-link-hover-missing')!;
    expect(card.textContent).toContain('未找到笔记');
    expect(card.textContent).toContain('未创建');

    card.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    flushSync();
    expect(opened).toEqual([]);
  });

  /* ---------------------------------------------------------------------- */
  /* N80: timing races around the hover close/dwell timers                  */
  /* ---------------------------------------------------------------------- */

  it('keeps a single 200 ms close countdown while the pointer keeps moving off the link', async () => {
    const { target, surface } = await mountHoverEditor();
    await openHover(target, surface);

    // Move off the link repeatedly, never resting long enough for a fresh
    // countdown: each miss must NOT restart the timer, so the card still closes
    // ~200 ms after the pointer first left the link.
    for (let i = 0; i < 5; i += 1) {
      move(surface, PLAIN_POS);
      await new Promise((resolve) => setTimeout(resolve, 90));
    }
    flushSync();
    expect(hoverCard(target)).toBeNull();
  });

  it('clears the old card immediately when the pointer moves from one link to another', async () => {
    const completeLinks = vi.fn(async (_dbPath: string, query: string) => {
      if (query === 'A') return [{ note_id: 101, title: 'A' }];
      if (query === 'B') return [{ note_id: 102, title: 'B' }];
      return [];
    });
    const notePreview = vi.fn(async (_dbPath: string, noteId: number) => ({
      id: noteId,
      title: noteId === 101 ? '笔记A' : '笔记B',
      excerpt: '',
    }));
    const api = linksApiStub({ completeLinks, notePreview });

    // `[[A]] 和 [[B]]`: A payload begins at text offset 2, B at offset 10.
    const { target, surface } = await mountHoverEditor({ text: '[[A]] 和 [[B]]', api });

    move(surface, 1 + 2); // inside A
    await vi.waitFor(() => expect(hoverTitle(target)).toBe('笔记A'), { timeout: 3000 });

    move(surface, 1 + 10); // inside B
    await tick();
    flushSync();
    // The A card must not linger while B's dwell runs; right after the switch
    // it is already gone (or replaced), never stale.
    expect(hoverTitle(target)).not.toBe('笔记A');

    await vi.waitFor(() => expect(hoverTitle(target)).toBe('笔记B'), { timeout: 3000 });
  });

  it('does not open for a link the pointer has already left (trailing move wins)', async () => {
    const { target, surface } = await mountHoverEditor();

    // The first move lands on the link and arms the dwell; the very next move
    // off the link arrives inside the 80 ms throttle window. If that final
    // move were dropped, the dwell would pop a card for the abandoned link.
    move(surface, LINK_POS);
    await new Promise((resolve) => setTimeout(resolve, 10));
    move(surface, PLAIN_POS);

    // Wait past the 300 ms dwell: no card may appear.
    await new Promise((resolve) => setTimeout(resolve, 400));
    flushSync();
    expect(hoverCard(target)).toBeNull();
  });

  it('does not treat a pointer outside the text block as a link hit', async () => {
    const { target, surface } = await mountHoverEditor();

    // The coordinates clamp to a position inside the link, but `posAtCoords`
    // reports `inside === -1` (whitespace just outside the text). That must be
    // a miss, not a hover.
    move(surface, LINK_POS, -1);
    await new Promise((resolve) => setTimeout(resolve, 400));
    flushSync();
    expect(hoverCard(target)).toBeNull();
  });

  it('cancels a pending dwell when the surface scrolls before it opens', async () => {
    const { target, surface } = await mountHoverEditor();

    move(surface, LINK_POS); // arms the 300 ms dwell; no card yet
    await new Promise((resolve) => setTimeout(resolve, 50));
    flushSync();
    expect(hoverCard(target)).toBeNull();

    const section = target.querySelector<HTMLElement>('.znote-surface');
    flushSync(() => section!.dispatchEvent(new Event('scroll')));
    await tick();

    // The pending dwell must be cancelled, so no card pops afterwards.
    await new Promise((resolve) => setTimeout(resolve, 400));
    flushSync();
    expect(hoverCard(target)).toBeNull();
  });
});
