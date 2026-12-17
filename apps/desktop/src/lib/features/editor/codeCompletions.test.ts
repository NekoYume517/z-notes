import { describe, expect, it } from 'vitest';
import { EditorState, TextSelection } from 'prosemirror-state';

import {
  applyCompletion,
  completionItemsFor,
  completionTargetAt,
  languageCompletions,
} from './codeCompletions';
import { editorSchema } from './schema';

function codeState(text: string, params = 'js', caret = text.length): EditorState {
  const block = editorSchema.nodes.code_block.create(
    { params, fence: '```' },
    text ? [editorSchema.text(text)] : [],
  );
  const doc = editorSchema.nodes.doc.create(null, [block]);
  const base = EditorState.create({ schema: editorSchema, doc });
  return base.apply(
    base.tr.setSelection(TextSelection.create(base.doc, 1 + caret)),
  );
}

function paragraphState(text: string): EditorState {
  const doc = editorSchema.nodes.doc.create(null, [
    editorSchema.nodes.paragraph.create(null, [editorSchema.text(text)]),
  ]);
  const base = EditorState.create({ schema: editorSchema, doc });
  return base.apply(
    base.tr.setSelection(TextSelection.create(base.doc, 1 + text.length)),
  );
}

describe('completion candidates', () => {
  it('provides language-specific candidates for the built-in presets', () => {
    const js = languageCompletions('js');
    const python = languageCompletions('python');
    const html = languageCompletions('html');
    const css = languageCompletions('css');
    const sql = languageCompletions('sql');
    expect(js.some((item) => item.label === 'const')).toBe(true);
    expect(python.some((item) => item.label === 'def')).toBe(true);
    expect(js.some((item) => item.label === 'def')).toBe(false);
    expect(html.some((item) => item.label === 'div' && item.kind === 'tag')).toBe(true);
    expect(css.some((item) => item.label === 'display' && item.kind === 'property')).toBe(true);
    expect(sql.some((item) => item.label === 'SELECT')).toBe(true);
    for (const id of [
      'ts', 'html', 'css', 'json', 'bash', 'sql', 'markdown', 'yaml',
      'java', 'go', 'rust', 'c', 'cpp', 'csharp', 'php', 'ruby', 'swift',
      'kotlin', 'lua',
    ]) {
      expect(languageCompletions(id).length, id).toBeGreaterThan(0);
    }
  });

  it('returns nothing for plain text, empty and unknown custom languages', () => {
    expect(languageCompletions('')).toEqual([]);
    expect(languageCompletions('text')).toEqual([]);
    expect(languageCompletions('my-lang')).toEqual([]);
    expect(languageCompletions('diff')).toEqual([]);
  });

  it('filters by prefix, ranks startsWith before contains and limits the list', () => {
    const con = completionItemsFor('js', 'con');
    expect(con.map((item) => item.label)).toContain('const');
    expect(con.map((item) => item.label)).toContain('console.log()');
    expect(completionItemsFor('js', 'zzzz')).toEqual([]);
    expect(completionItemsFor('html', 'a', 3).length).toBeLessThanOrEqual(3);

    const font = completionItemsFor('css', 'font-');
    expect(font.map((item) => item.label)).toContain('font-size');
    expect(font.map((item) => item.label)).toContain('font-weight');

    const sql = completionItemsFor('sql', 'sel');
    expect(sql[0].label).toBe('SELECT');

    // A complete keyword suppresses the list so Enter starts a new line.
    expect(completionItemsFor('js', 'const')).toEqual([]);
    expect(completionItemsFor('python', 'in')).toEqual([]);
  });

  it('resolves aliases such as py, md and javascript', () => {
    expect(languageCompletions('py').some((item) => item.label === 'print')).toBe(true);
    expect(languageCompletions('javascript').some((item) => item.label === 'const')).toBe(true);
    expect(languageCompletions('md').some((item) => item.label === 'bold')).toBe(true);
  });
});

describe('completion targets', () => {
  it('finds the identifier prefix before the caret inside a code block', () => {
    const target = completionTargetAt(codeState('const con', 'js'));
    expect(target).toMatchObject({ prefix: 'con', language: 'js' });
    expect(target?.from).toBe(7); // content starts at 1; "const " is 6 chars
    expect(target?.to).toBe(10);

    const alias = completionTargetAt(codeState('def', 'py'));
    expect(alias).toMatchObject({ prefix: 'def', language: 'python' });

    const css = completionTargetAt(codeState('color: red; font-s', 'css'));
    expect(css).toMatchObject({ prefix: 'font-s', language: 'css' });

    const html = completionTargetAt(codeState('<di', 'html'));
    expect(html).toMatchObject({ prefix: 'di', language: 'html' });
  });

  it('ignores comments, strings, plain text, unknown languages and paragraphs', () => {
    expect(completionTargetAt(codeState('// con', 'js'))).toBeNull();
    expect(completionTargetAt(codeState('/* con', 'js'))).toBeNull();
    const stringText = 'const s = "con"';
    const insideString = codeState(stringText, 'js', stringText.indexOf('"con"') + 4);
    expect(completionTargetAt(insideString)).toBeNull();
    expect(completionTargetAt(codeState('con', ''))).toBeNull();
    expect(completionTargetAt(codeState('con', 'my-lang'))).toBeNull();
    expect(completionTargetAt(paragraphState('con'))).toBeNull();
  });
});

describe('accepting a completion', () => {
  it('replaces the prefix and places the caret inside console.log()', () => {
    const state = codeState('const con', 'js');
    const target = completionTargetAt(state)!;
    const item = completionItemsFor('js', 'con').find((entry) => entry.label === 'console.log()')!;
    const next = state.apply(applyCompletion(state, target, item));
    const text = next.doc.firstChild?.textContent ?? '';
    expect(text).toBe('const console.log()');
    const caret = next.selection.from - 1;
    expect(text.slice(0, caret)).toBe('const console.log(');
    expect(text.slice(caret)).toBe(')');
  });

  it('keeps surrounding text and replaces CSS properties with colon/space', () => {
    const state = codeState('color: red; dis', 'css');
    const target = completionTargetAt(state)!;
    const item = completionItemsFor('css', 'dis').find((entry) => entry.label === 'display')!;
    const next = state.apply(applyCompletion(state, target, item));
    expect(next.doc.firstChild?.textContent).toBe('color: red; display: ');
    expect(next.selection.from - 1).toBe('color: red; display: '.length);
  });

  it('adapts HTML tag snippets after < and </', () => {
    const open = codeState('<di', 'html');
    const openTarget = completionTargetAt(open)!;
    const div = languageCompletions('html').find((entry) => entry.label === 'div')!;
    const openNext = open.apply(applyCompletion(open, openTarget, div));
    expect(openNext.doc.firstChild?.textContent).toBe('<div></div>');
    expect(openNext.selection.from - 1).toBe('<div>'.length);

    const close = codeState('</di', 'html');
    const closeTarget = completionTargetAt(close)!;
    const closeNext = close.apply(applyCompletion(close, closeTarget, div));
    expect(closeNext.doc.firstChild?.textContent).toBe('</div>');
    expect(closeNext.selection.from - 1).toBe('</div>'.length);
  });

  it('accepts markdown snippets and clamps offsets', () => {
    const state = codeState('bo', 'markdown');
    const target = completionTargetAt(state)!;
    const bold = completionItemsFor('markdown', 'bo').find((entry) => entry.label === 'bold')!;
    const next = state.apply(applyCompletion(state, target, bold));
    expect(next.doc.firstChild?.textContent).toBe('****');
    expect(next.selection.from - 1).toBe(2);
  });
});
