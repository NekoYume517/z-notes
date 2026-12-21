import { createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import WorkspaceEditorPane from './WorkspaceEditorPane';
import { editorSchema } from '../editor/schema';
import {
  EDITOR_SCROLL_STORAGE_KEY,
  readNoteScroll,
  saveNoteScroll,
  type EditorScrollControl,
} from './editorScrollMemory';

/* jsdom has no layout: give every `.editor-scroll` a deterministic scroll box. */
const heights = new WeakMap<HTMLElement, { scrollHeight: number; clientHeight: number }>();
const tops = new WeakMap<HTMLElement, number>();

beforeEach(() => {
  Object.defineProperty(HTMLElement.prototype, 'scrollHeight', {
    configurable: true,
    get() {
      if (heights.has(this)) return heights.get(this)!.scrollHeight;
      return this.classList?.contains('editor-scroll') ? 2000 : 0;
    },
  });
  Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
    configurable: true,
    get() {
      if (heights.has(this)) return heights.get(this)!.clientHeight;
      return this.classList?.contains('editor-scroll') ? 600 : 0;
    },
  });
  Object.defineProperty(HTMLElement.prototype, 'scrollTop', {
    configurable: true,
    get() {
      return tops.get(this) ?? 0;
    },
    set(value: number) {
      tops.set(this, value);
    },
  });
  localStorage.removeItem(EDITOR_SCROLL_STORAGE_KEY);
});

afterEach(() => {
  localStorage.removeItem(EDITOR_SCROLL_STORAGE_KEY);
});

const doc = editorSchema.node('doc', null, [
  editorSchema.node('paragraph', null, [editorSchema.text('正文内容')]),
]);

function StubEditor() {
  return createElement('div', { className: 'ProseMirror', 'data-stub-editor': 'true' });
}

function makeProps(overrides: Record<string, unknown> = {}) {
  const control: { current: EditorScrollControl | null } = { current: null };
  const props = {
    activeTab: 'browse',
    activeNote: {
      node: {
        id: 1,
        uid: 'u1',
        title: '笔记一',
        node_type: 'note',
        parent_id: null,
        created_at: '2026-01-01T00:00:00Z',
        updated_at: '2026-01-01T00:00:00Z',
      },
      blocks: [],
    },
    currentDoc: doc,
    dbPath: null,
    initState: 'ready',
    lazyError: null,
    noteDir: null,
    noteDirReady: true,
    attachmentSizes: {},
    editorSessionKey: 1,
    editorKey: 1,
    sourceView: false,
    readingWidth: 720,
    readingFullWidth: false,
    firstLineIndent: false,
    narrow: true,
    editorColumnRef: { current: null },
    toolbarSlot: null,
    setToolbarSlot: () => {},
    detailCollapsed: true,
    detailVisible: false,
    detailId: 'detail',
    detailTab: 'outline',
    tagFilterIds: null,
    outlineItems: [],
    wordCount: { words: 0, chars: 0 },
    OutlinePanelComponent: null,
    BacklinksPanelComponent: null,
    TagsPanelComponent: null,
    MetadataPanelComponent: null,
    HistoryPanelComponent: null,
    WordCountComponent: null,
    EditorComponent: StubEditor,
    sourceMode: null,
    notes: { tree: [] },
    saveState: { status: 'idle', pending: false, error: null },
    permanentSaveFailure: false,
    autosave: null,
    abandonControl: { abandonDialog: false },
    titleDraft: '',
    titleEditing: false,
    commitTitle: async () => {},
    handleTitleKeydown: () => {},
    handleTitleFocus: () => {},
    handleTitleChange: () => {},
    people: undefined,
    collabConfig: null,
    onPresence: () => {},
    bindEditor: () => {},
    handleEditorChange: () => {},
    handleOpenUrl: async () => {},
    handleRevealUrl: async () => {},
    handleExportAttachment: async () => {},
    openNoteById: async () => {},
    toggleSourceView: async () => {},
    closeEditor: async () => {},
    commitReadingWidth: () => {},
    toggleReadingFullWidth: () => {},
    toggleDetail: () => {},
    selectDetailTab: () => {},
    handleDetailTabKeydown: () => {},
    jumpToHeading: () => {},
    handleTagFilter: () => {},
    retryOpenNote: () => {},
    newNote: () => {},
    onMoveToFolder: async () => true,
    docSize: { bytes: 10, lines: 1 },
    shareAvailability: { available: false, reason: '', serverUrl: '' },
    shareOpenNoteId: null,
    setShareOpenNote: () => {},
    accessToken: '',
    publishNoteBeforeShare: async () => ({ outcome: 'already_published', doc_id: '', message: '' }),
    retryShareSync: async () => {},
    shareMode: 'account',
    tempShareMapping: null,
    tempShareGetMarkdown: () => '',
    tempShareCreate: async () => {
      throw new Error('unused');
    },
    tempShareRevoke: async () => {},
    tempShareForget: () => {},
    scrollControlRef: control,
    ...overrides,
  };
  return { props, control };
}

const roots: Array<{ root: Root; target: HTMLElement }> = [];

function renderPane(overrides: Record<string, unknown> = {}) {
  const target = document.createElement('div');
  document.body.appendChild(target);
  const root = createRoot(target);
  const { props, control } = makeProps(overrides);
  flushSync(() => root.render(createElement(WorkspaceEditorPane, props as never)));
  const entry = { root, target };
  roots.push(entry);
  return { target, root, control, props };
}

function rerender(
  entry: { root: Root },
  previous: Record<string, unknown>,
  overrides: Record<string, unknown>,
) {
  flushSync(() =>
    entry.root.render(
      createElement(WorkspaceEditorPane, { ...previous, ...overrides } as never),
    ),
  );
}

afterEach(() => {
  while (roots.length > 0) {
    const entry = roots.pop()!;
    flushSync(() => entry.root.unmount());
    entry.target.remove();
  }
});

function scroller(target: HTMLElement): HTMLElement {
  const el = target.querySelector<HTMLElement>('.editor-scroll');
  if (!el) throw new Error('missing .editor-scroll');
  return el;
}

function note(id: number, title: string) {
  return {
    node: {
      id,
      uid: `u${id}`,
      title,
      node_type: 'note',
      parent_id: null,
      created_at: '2026-01-01T00:00:00Z',
      updated_at: '2026-01-01T00:00:00Z',
    },
    blocks: [],
  };
}

describe('WorkspaceEditorPane scroll memory', () => {
  it('restores a saved scroll position when the note opens', async () => {
    saveNoteScroll(1, 420);
    const { target } = renderPane();
    await vi.waitFor(() => expect(scroller(target).scrollTop).toBe(420));
    expect(readNoteScroll(1)).toBe(420);
  });

  it('skips restore when the session is an explicit jump', async () => {
    saveNoteScroll(1, 420);
    const { target } = renderPane({ skipScrollRestore: true });
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(scroller(target).scrollTop).toBe(0);
  });

  it('saves the current scroll position on scroll and flush', () => {
    const { target, control } = renderPane();
    const el = scroller(target);
    el.scrollTop = 260;
    el.dispatchEvent(new Event('scroll'));
    control.current?.flushSave();
    expect(readNoteScroll(1)).toBe(260);
  });

  it('flushes the old note and restores the next note on switch', async () => {
    saveNoteScroll(1, 300);
    saveNoteScroll(2, 180);
    const first = renderPane();
    await vi.waitFor(() => expect(scroller(first.target).scrollTop).toBe(300));
    const oldEl = scroller(first.target);
    oldEl.scrollTop = 260;
    oldEl.dispatchEvent(new Event('scroll'));
    rerender(first, first.props, {
      activeNote: note(2, '笔记二'),
      editorSessionKey: 2,
      editorKey: 2,
    });
    expect(readNoteScroll(1)).toBe(260);
    await vi.waitFor(() => expect(scroller(first.target).scrollTop).toBe(180));
  });

  it('remembers the position across close/unmount and reopen', async () => {
    const first = renderPane();
    const el = scroller(first.target);
    el.scrollTop = 340;
    el.dispatchEvent(new Event('scroll'));
    flushSync(() => first.root.unmount());
    first.target.remove();
    roots.pop();
    expect(readNoteScroll(1)).toBe(340);

    const second = renderPane();
    await vi.waitFor(() => expect(scroller(second.target).scrollTop).toBe(340));
  });

  it('stops retrying when the shell cancels the restore', async () => {
    saveNoteScroll(1, 1500);
    const { target, control } = renderPane();
    const el = scroller(target);
    // Saved 1500 exceeds the 1400px max scroll: the loop keeps waiting for
    // content to grow and clamps the first frame to 1400.
    await vi.waitFor(() => expect(el.scrollTop).toBe(1400));
    control.current?.cancelRestore();
    heights.set(el, { scrollHeight: 4000, clientHeight: 600 });
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(el.scrollTop).toBe(1400);
  });

  it('stops retrying when the user scrolls or presses a key', async () => {
    saveNoteScroll(1, 1500);
    const { target } = renderPane();
    const el = scroller(target);
    await vi.waitFor(() => expect(el.scrollTop).toBe(1400));
    window.dispatchEvent(new Event('wheel'));
    heights.set(el, { scrollHeight: 4000, clientHeight: 600 });
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(el.scrollTop).toBe(1400);
  });
});
