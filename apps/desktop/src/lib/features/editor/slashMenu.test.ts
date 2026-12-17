/**
 * `/` slash menu (N95) — pure tests.
 *
 * Target detection, filtering and every entry's execution are exercised against
 * real `EditorState`s, so the menu's behaviour is pinned without a DOM. The
 * mounted-editor wiring (open / keys / execute) is covered in
 * `editorInteraction.dom.test.ts`.
 */
import { describe, expect, it } from 'vitest';
import { EditorState, TextSelection } from 'prosemirror-state';

import { editorSchema } from './schema';
import {
  applySlashItem,
  filterSlashItems,
  slashTargetAt,
  SLASH_ITEMS,
  type SlashItemId,
} from './slashMenu';

/** A paragraph with `text`, caret at the end (default) or `caret`. */
function stateWith(text: string, caret = text.length): EditorState {
  const children = text.length > 0 ? [editorSchema.text(text)] : [];
  const doc = editorSchema.node('doc', null, [editorSchema.node('paragraph', null, children)]);
  const base = EditorState.create({ schema: editorSchema, doc });
  return base.apply(base.tr.setSelection(TextSelection.create(base.doc, 1 + caret)));
}

describe('slashTargetAt', () => {
  it('opens on a lone "/" in an empty paragraph', () => {
    const t = slashTargetAt(stateWith('/'));
    expect(t).not.toBeNull();
    expect(t!.query).toBe('');
    expect(t!.from).toBe(1);
    expect(t!.to).toBe(2);
  });

  it('reads the typed query', () => {
    expect(slashTargetAt(stateWith('/h2'))?.query).toBe('h2');
  });

  it('does not open mid-sentence', () => {
    expect(slashTargetAt(stateWith('abc/'))).toBeNull();
  });

  it('does not open once the query contains whitespace', () => {
    expect(slashTargetAt(stateWith('/a b'))).toBeNull();
  });

  it('does not open when text follows the caret', () => {
    // Caret after "/" but before "xyz".
    expect(slashTargetAt(stateWith('/xyz', 1))).toBeNull();
  });

  it('does not open in a code block', () => {
    const doc = editorSchema.node('doc', null, [editorSchema.node('code_block', null, [])]);
    const s = EditorState.create({ schema: editorSchema, doc });
    const withSlash = s.apply(s.tr.insertText('/', 1));
    expect(slashTargetAt(withSlash)).toBeNull();
  });

  it('opens inside a heading so the slash entries can reshape it', () => {
    const doc = editorSchema.node('doc', null, [
      editorSchema.node('heading', { level: 2 }, [editorSchema.text('/')]),
    ]);
    const base = EditorState.create({ schema: editorSchema, doc });
    const state = base.apply(base.tr.setSelection(TextSelection.create(base.doc, 2)));
    expect(slashTargetAt(state)).not.toBeNull();

    let nextDoc: typeof doc | null = null;
    const ran = applySlashItem('h1', state, (tr) => {
      nextDoc = tr.doc;
    });
    expect(ran).toBe(true);
    expect(nextDoc!.firstChild!.type.name).toBe('heading');
    expect(nextDoc!.firstChild!.attrs.level).toBe(1);
    expect(() => nextDoc!.check()).not.toThrow();

    let listDoc: typeof doc | null = null;
    applySlashItem('bullet', state, (tr) => {
      listDoc = tr.doc;
    });
    expect(listDoc!.firstChild!.type.name).toBe('bullet_list');
    expect(() => listDoc!.check()).not.toThrow();
  });

  it('does not open inside a list/task item paragraph that cannot be reshaped', () => {
    const doc = editorSchema.node('doc', null, [
      editorSchema.node('bullet_list', null, [
        editorSchema.node('list_item', null, [
          editorSchema.node('paragraph', null, [editorSchema.text('/')]),
        ]),
      ]),
    ]);
    const base = EditorState.create({ schema: editorSchema, doc });
    const state = base.apply(base.tr.setSelection(TextSelection.create(base.doc, 4)));
    expect(slashTargetAt(state)).toBeNull();
  });
});

describe('filterSlashItems', () => {
  it('shows every entry for an empty query', () => {
    expect(filterSlashItems('').length).toBe(SLASH_ITEMS.length);
  });

  it('filters by label', () => {
    const labels = filterSlashItems('标').map((i) => i.label);
    expect(labels).toEqual(['标题 1', '标题 2', '标题 3', '标题 4', '标题 5', '标题 6']);
  });

  it('filters by keyword and id', () => {
    expect(filterSlashItems('code').map((i) => i.id)).toEqual(['code']);
    expect(filterSlashItems('bul').map((i) => i.id)).toEqual(['bullet']);
    expect(filterSlashItems('提示').map((i) => i.id)).toEqual(['callout']);
    expect(filterSlashItems('toggle').map((i) => i.id)).toEqual(['details']);
  });

  it('returns nothing for an unknown query', () => {
    expect(filterSlashItems('zzzzz')).toEqual([]);
  });
});

describe('applySlashItem — block entries', () => {
  const expected: Partial<Record<SlashItemId, string>> = {
    h1: 'heading',
    h2: 'heading',
    h3: 'heading',
    bullet: 'bullet_list',
    ordered: 'ordered_list',
    task: 'task_list',
    code: 'code_block',
    quote: 'blockquote',
    callout: 'callout',
    details: 'details',
    table: 'table',
    hr: 'hr',
  };

  for (const [id, nodeName] of Object.entries(expected) as [SlashItemId, string][]) {
    it(`${id} reshapes the empty paragraph into ${nodeName}`, () => {
      const state = stateWith('/');
      let tr: import('prosemirror-state').Transaction | undefined;
      const ok = applySlashItem(id, state, (t) => {
        tr = t;
      });
      expect(ok).toBe(true);
      expect(tr).toBeDefined();
      const next = state.apply(tr!);
      expect(next.doc.firstChild?.type).toBe(editorSchema.nodes[nodeName]);
      expect(() => next.doc.check()).not.toThrow();
      // The leading "/" is gone.
      expect(next.doc.textContent).not.toContain('/');
    });
  }

  it('h2 yields a level-2 heading', () => {
    const state = stateWith('/h2');
    let tr: import('prosemirror-state').Transaction | undefined;
    applySlashItem('h2', state, (t) => {
      tr = t;
    });
    expect(Number(state.apply(tr!).doc.firstChild?.attrs.level)).toBe(2);
  });
});

describe('applySlashItem — host entries', () => {
  it('removes the "/query" then calls the link hook', () => {
    const state = stateWith('/link');
    let count = 0;
    let linked = false;
    const ok = applySlashItem('link', state, () => {
      count += 1;
    }, { onLink: () => (linked = true) });
    expect(ok).toBe(true);
    expect(count).toBe(1);
    expect(linked).toBe(true);
  });

  it('removes the "/query" then calls the attachment hook', () => {
    const state = stateWith('/att');
    let attached = false;
    applySlashItem('attachment', state, () => {}, { onAttachment: () => (attached = true) });
    expect(attached).toBe(true);
  });

  it('does nothing without an active trigger', () => {
    const state = stateWith('hello');
    let dispatched = 0;
    expect(applySlashItem('h1', state, () => (dispatched += 1))).toBe(false);
    expect(dispatched).toBe(0);
  });
});
