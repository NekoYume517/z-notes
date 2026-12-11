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
import { markdownTextInput, matchMarkdownInput, type TextInputHost } from './inputRules';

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

  it('does not convert "#### " (not a heading shortcut)', () => {
    const next = type(caretState(), '#### ');
    expect(first(next.doc)?.type).toBe(editorSchema.nodes.paragraph);
    expect(first(next.doc)?.textContent).toBe('#### ');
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
