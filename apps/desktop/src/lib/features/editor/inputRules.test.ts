/**
 * Markdown input rules (N95).
 *
 * Pure tests drive `matchMarkdownInput` / `markdownTextInput` through real
 * `EditorState`s: each rule is exercised by typing it character by character
 * (normal insertion until the trigger completes, then the conversion), so the
 * "convert as you type" behaviour is pinned exactly as the editor runs it.
 */
import { describe, expect, it } from 'vitest';
import { EditorState, TextSelection } from 'prosemirror-state';
import type { Node as PMNode } from 'prosemirror-model';

import { editorSchema } from './schema';
import { markdownBeforeInput, markdownTextInput, matchMarkdownInput, type TextInputHost } from './inputRules';

/** A one-paragraph document with the caret collapsed at `caret` (default: end). */
function caretState(text = '', caret = text.length): EditorState {
  const children = text.length > 0 ? [editorSchema.text(text)] : [];
  const doc = editorSchema.node('doc', null, [editorSchema.node('paragraph', null, children)]);
  const base = EditorState.create({ schema: editorSchema, doc });
  return base.apply(base.tr.setSelection(TextSelection.create(base.doc, 1 + caret)));
}

/**
 * Feed `chars` one at a time through the same path the view uses: each char is
 * either converted by a rule or inserted normally. Mirrors `handleTextInput`.
 */
function type(state: EditorState, chars: string): EditorState {
  let current = state;
  for (const ch of chars) {
    const from = current.selection.from;
    const to = current.selection.to;
    const tr = matchMarkdownInput(current, from, to, ch);
    current = current.apply(tr ?? current.tr.insertText(ch, from, to));
  }
  return current;
}

function first(doc: PMNode): PMNode | null {
  return doc.firstChild;
}

describe('matchMarkdownInput — block triggers', () => {
  it('converts "# " to a level-1 heading', () => {
    const next = type(caretState(), '# ');
    expect(first(next.doc)?.type).toBe(editorSchema.nodes.heading);
    expect(Number(first(next.doc)?.attrs.level)).toBe(1);
    expect(first(next.doc)?.content.size).toBe(0);
    expect(() => next.doc.check()).not.toThrow();
  });

  it('converts "## " and "### " to levels 2 and 3', () => {
    const two = type(caretState(), '## ');
    expect(first(two.doc)?.type).toBe(editorSchema.nodes.heading);
    expect(Number(first(two.doc)?.attrs.level)).toBe(2);
    expect(Number(first(type(caretState(), '### ').doc)?.attrs.level)).toBe(3);
  });

  it('converts "#### " through "###### " to levels 4-6 and stops at seven hashes', () => {
    const four = type(caretState(), '#### ');
    expect(first(four.doc)?.type).toBe(editorSchema.nodes.heading);
    expect(Number(first(four.doc)?.attrs.level)).toBe(4);
    expect(Number(first(type(caretState(), '##### ').doc)?.attrs.level)).toBe(5);
    expect(Number(first(type(caretState(), '###### ').doc)?.attrs.level)).toBe(6);
    const seven = type(caretState(), '####### ');
    expect(first(seven.doc)?.type).toBe(editorSchema.nodes.paragraph);
    expect(first(seven.doc)?.textContent).toBe('####### ');
  });

  it('converts "- " and "* " to a bullet list', () => {
    for (const trigger of ['- ', '* ']) {
      const next = type(caretState(), trigger);
      expect(first(next.doc)?.type, trigger).toBe(editorSchema.nodes.bullet_list);
      expect(() => next.doc.check()).not.toThrow();
    }
  });

  it('converts "1. " to an ordered list', () => {
    const next = type(caretState(), '1. ');
    expect(first(next.doc)?.type).toBe(editorSchema.nodes.ordered_list);
    expect(() => next.doc.check()).not.toThrow();
  });

  it('converts "> " to a blockquote', () => {
    const next = type(caretState(), '> ');
    expect(first(next.doc)?.type).toBe(editorSchema.nodes.blockquote);
    expect(() => next.doc.check()).not.toThrow();
  });

  it('converts "```" to a code block', () => {
    const next = type(caretState(), '```');
    expect(first(next.doc)?.type).toBe(editorSchema.nodes.code_block);
    expect(() => next.doc.check()).not.toThrow();
  });

  it('converts "---" to a horizontal rule with a trailing paragraph', () => {
    const next = type(caretState(), '---');
    expect(first(next.doc)?.type).toBe(editorSchema.nodes.hr);
    expect(next.doc.childCount).toBe(2);
    expect(next.doc.lastChild?.type).toBe(editorSchema.nodes.paragraph);
    expect(() => next.doc.check()).not.toThrow();
  });

  it('leaves ordinary text untouched', () => {
    const next = type(caretState(), 'hello # world');
    expect(first(next.doc)?.type).toBe(editorSchema.nodes.paragraph);
    expect(first(next.doc)?.textContent).toBe('hello # world');
  });

  it('does not trigger when the trigger is not at the block start', () => {
    const next = type(caretState('abc'), ' # ');
    expect(first(next.doc)?.type).toBe(editorSchema.nodes.paragraph);
    expect(first(next.doc)?.textContent).toBe('abc # ');
  });
});

describe('matchMarkdownInput — guards', () => {
  it('returns null when the caret is not at the end of the block', () => {
    const state = caretState('ab', 0); // caret before "ab"
    expect(matchMarkdownInput(state, 1, 1, '# ')).toBeNull();
  });

  it('returns null inside a code block', () => {
    const doc = editorSchema.node('doc', null, [editorSchema.node('code_block', null, [])]);
    const state = EditorState.create({ schema: editorSchema, doc });
    const pos = 1; // start of the code block's text content
    const withCaret = state.apply(state.tr.setSelection(TextSelection.create(state.doc, pos)));
    expect(matchMarkdownInput(withCaret, pos, pos, '# ')).toBeNull();
  });

  it('returns null for a non-collapsed range', () => {
    const state = caretState('abc');
    expect(matchMarkdownInput(state, 1, 3, '# ')).toBeNull();
  });
});

describe('markdownTextInput — IME guard', () => {
  /** A minimal host that records dispatches; `composing` is fixed per instance. */
  function host(state: EditorState, composing: boolean): TextInputHost & { dispatched: number } {
    let current = state;
    const self = {
      composing,
      get state() {
        return current;
      },
      dispatched: 0,
      dispatch(tr: Parameters<TextInputHost['dispatch']>[0]) {
        current = current.apply(tr);
        self.dispatched += 1;
      },
    };
    return self;
  }

  it('declines every rule while composing (IME commit inserted verbatim)', () => {
    const h = host(caretState(), true);
    expect(markdownTextInput(h, 1, 1, '# ')).toBe(false);
    expect(h.dispatched).toBe(0);
  });

  it('applies a rule once composition ends', () => {
    const h = host(caretState(), false);
    expect(markdownTextInput(h, 1, 1, '# ')).toBe(true);
    expect(h.dispatched).toBe(1);
  });
});

describe('matchMarkdownInput — task lists and merged quotes', () => {
  it('converts "- [ ] " and "- [x] " into task lists with the right checked state', () => {
    const unchecked = type(caretState(), '- [ ] ');
    expect(first(unchecked.doc)?.type).toBe(editorSchema.nodes.task_list);
    const taskItem = first(unchecked.doc)?.firstChild;
    expect(taskItem?.type.name).toBe('task_item');
    expect(taskItem?.attrs.checked).toBe(false);
    expect(first(unchecked.doc)?.textContent).toBe('');
    expect(() => unchecked.doc.check()).not.toThrow();

    const checked = type(caretState(), '- [x] ');
    expect(first(checked.doc)?.type).toBe(editorSchema.nodes.task_list);
    expect(first(checked.doc)?.firstChild?.attrs.checked).toBe(true);
    expect(first(checked.doc)?.textContent).toBe('');
  });

  it('converts a bare "[ ] " / "[x] " paragraph into a task item too', () => {
    const plain = type(caretState(), '[ ] ');
    expect(first(plain.doc)?.type).toBe(editorSchema.nodes.task_list);
    expect(first(plain.doc)?.firstChild?.attrs.checked).toBe(false);
    const done = type(caretState(), '[x] ');
    expect(first(done.doc)?.textContent).toBe('');
    expect(first(done.doc)?.firstChild?.attrs.checked).toBe(true);
  });

  it('merges a new quote into an adjacent blockquote instead of creating a second one', () => {
    const quote = editorSchema.node('blockquote', null, [
      editorSchema.node('paragraph', null, [editorSchema.text('a')]),
    ]);
    const doc = editorSchema.node('doc', null, [quote, editorSchema.node('paragraph', null, [])]);
    const base = EditorState.create({ schema: editorSchema, doc });
    const start = base.apply(base.tr.setSelection(TextSelection.create(base.doc, 6)));
    const next = type(start, '> ');
    expect(next.doc.childCount).toBe(1);
    expect(next.doc.firstChild?.type.name).toBe('blockquote');
    expect(next.doc.firstChild?.childCount).toBe(2);
    expect(() => next.doc.check()).not.toThrow();
  });
});

describe('markdownBeforeInput — beforeinput path used by the real editor', () => {
  const host = (state: EditorState, composing = false): TextInputHost => ({
    composing,
    state,
    dispatch: () => {},
  });

  it('returns the conversion transaction for pending insertText data', () => {
    const state = caretState('####');
    const caret = state.selection.from;
    const tr = markdownBeforeInput(host(state), caret, caret, ' ');
    expect(tr).not.toBeNull();
    expect(tr!.doc.firstChild?.type.name).toBe('heading');
    expect(tr!.doc.firstChild?.attrs.level).toBe(4);
    expect(tr!.doc.firstChild?.textContent).toBe('');
  });

  it('ignores ordinary text, composing input and non-trigger lines', () => {
    const state = caretState('####');
    const caret = state.selection.from;
    expect(markdownBeforeInput(host(state), caret, caret, 'x')).toBeNull();
    expect(markdownBeforeInput(host(state), caret, caret, ' ', true)).toBeNull();
    expect(markdownBeforeInput(host(state, true), caret, caret, ' ')).toBeNull();
    expect(markdownBeforeInput(host(state), caret, caret, '')).toBeNull();
  });
});

describe('task marker inside an existing task item', () => {
  it('clears the marker and updates the checkbox instead of nesting a list', () => {
    const taskList = editorSchema.node('task_list', null, [
      editorSchema.node('task_item', { checked: false }, [
        editorSchema.node('paragraph', null, [editorSchema.text('[x]')]),
      ]),
    ]);
    const doc = editorSchema.node('doc', null, [taskList]);
    const base = EditorState.create({ schema: editorSchema, doc });
    // task_list > task_item > paragraph > "[x]" — end of the paragraph text.
    const caret = 1 + 1 + 1 + 3;
    const tr = markdownBeforeInput(
      { composing: false, state: base, dispatch: () => {} },
      caret,
      caret,
      ' ',
    );
    expect(tr).not.toBeNull();
    const list = tr!.doc.firstChild!;
    expect(list.type.name).toBe('task_list');
    expect(list.childCount).toBe(1);
    expect(list.firstChild?.type.name).toBe('task_item');
    expect(list.firstChild?.attrs.checked).toBe(true);
    expect(list.firstChild?.firstChild?.type.name).toBe('paragraph');
    expect(list.firstChild?.firstChild?.textContent).toBe('');
  });
});
